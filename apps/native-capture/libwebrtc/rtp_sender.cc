#include <fcntl.h>
#include <io.h>
#include <winsock2.h>

#include <algorithm>
#include <array>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <functional>
#include <iostream>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <span>
#include <sstream>
#include <string>
#include <string_view>
#include <utility>
#include <variant>
#include <vector>

#include "api/audio_codecs/builtin_audio_decoder_factory.h"
#include "api/audio_codecs/builtin_audio_encoder_factory.h"
#include "api/create_peerconnection_factory.h"
#include "api/data_channel_interface.h"
#include "api/field_trials.h"
#include "api/frame_transformer_factory.h"
#include "api/frame_transformer_interface.h"
#include "api/jsep.h"
#include "api/make_ref_counted.h"
#include "api/peer_connection_interface.h"
#include "api/rtc_event_log_output_file.h"
#include "api/units/timestamp.h"
#include "api/video/video_codec_type.h"
#include "api/video_codecs/builtin_video_decoder_factory.h"
#include "api/video_codecs/builtin_video_encoder_factory.h"
#include "api/video_codecs/sdp_video_format.h"
#include "api/video_codecs/video_encoder.h"
#include "api/video_codecs/video_encoder_factory.h"
#include "json/json.h"
#include "p2p/base/port.h"
#include "rtc_base/copy_on_write_buffer.h"
#include "rtc_base/ssl_adapter.h"
#include "rtc_base/thread.h"

namespace {
using namespace webrtc;
using Pc = PeerConnectionInterface;

constexpr uint32_t kMaxFrameBytes = 4 * 1024 * 1024;
constexpr int kControlId = 24;
constexpr size_t kMaxQueuedCandidates = 128;
constexpr char kControlLabel[] = "babagan-remote-control-v1";
constexpr char kLibwebrtcSdpAttribute[] = "a=x-babagan-native-libwebrtc:1\r\n";
constexpr char kCursorSdpAttribute[] = "a=x-babagan-remote-cursor:1\r\n";
constexpr uint64_t kMaxCursorEpoch = 9'007'199'254'740'991;
constexpr size_t kMaxPendingCursorFrames = 8;
constexpr std::array<std::string_view, 13> kCursorShapes = {
    "arrow",       "text",      "wait",        "crosshair",   "hand",
    "ew-resize",   "ns-resize", "nwse-resize", "nesw-resize", "move",
    "not-allowed", "progress",  "hidden"};
constexpr char kTrials[] =
    "WebRTC-ExtraICEPing/Enabled/"
    "WebRTC-IceFieldTrials/"
    "stop_gather_on_strongly_connected:false,babagan_direct_rtt_selection:"
    "true/";

std::string SenderFieldTrials() {
  std::string trials = kTrials;
  trials += "WebRTC-Babagan-WindowsPacer/Enabled";
  if (const char* requested = std::getenv("BABAGAN_RTP_PACER_BURST_MS")) {
    char* end = nullptr;
    const long burst_ms = std::strtol(requested, &end, 10);
    if (end != requested && !*end && burst_ms >= 1 && burst_ms <= 40) {
      trials += ",burst_ms:";
      trials += std::to_string(burst_ms);
    }
  }
  trials += '/';
  if (const char* requested = std::getenv("BABAGAN_RTP_TEST_PLAYOUT_MAX_MS")) {
    char* end = nullptr;
    const long max_ms = std::strtol(requested, &end, 10);
    if (end != requested && !*end && max_ms >= 20 && max_ms <= 100) {
      // The extension encodes its limits in 10 ms units. A nonzero minimum
      // preserves the receiving renderer's normal cadence.
      trials += "WebRTC-ForceSendPlayoutDelay/min_ms:10,max_ms:";
      trials += std::to_string((max_ms / 10) * 10);
      trials += '/';
    }
  }
  return trials;
}

bool StartDiagnosticEventLog(Pc* peer) {
  const char* directory = std::getenv("BABAGAN_RTP_EVENT_LOG_DIR");
  if (!directory || !*directory)
    return false;
  std::string path(directory);
  if (path.back() != '/' && path.back() != '\\')
    path += '/';
  path += "babagan-rtp-" + std::to_string(GetCurrentProcessId()) + "-" +
          std::to_string(
              std::chrono::steady_clock::now().time_since_epoch().count()) +
          ".rlog";
  auto output = std::make_unique<RtcEventLogOutputFile>(path, 16 * 1024 * 1024);
  if (!peer->StartRtcEventLog(std::move(output), /*output_period_ms=*/1000)) {
    std::cerr << "Could not start the requested WebRTC event log.\n";
    return false;
  }
  return true;
}

void Emit(Json::Value event) {
  static std::mutex lock;
  Json::StreamWriterBuilder writer;
  writer["indentation"] = "";
  std::lock_guard<std::mutex> hold(lock);
  std::cout << Json::writeString(writer, event) << std::endl;
}

void Emit(std::string_view type, std::string_view key, std::string value) {
  Json::Value event;
  event["type"] = std::string(type);
  event[std::string(key)] = std::move(value);
  Emit(std::move(event));
}

void Error(std::string message) {
  Emit("error", "message", std::move(message));
}

uint64_t ReadBigEndian(std::span<const uint8_t> bytes) {
  uint64_t value = 0;
  for (auto byte : bytes)
    value = (value << 8) | byte;
  return value;
}

uint32_t ToRtpTime(uint64_t us, uint32_t frequency) {
  return static_cast<uint32_t>(us / 1'000'000 * frequency +
                               us % 1'000'000 * frequency / 1'000'000);
}

std::optional<Json::Value> ReadJson(std::span<const uint8_t> body) {
  if (body.empty() || body.size() > 65536)
    return std::nullopt;
  Json::CharReaderBuilder factory;
  factory["failIfExtra"] = true;
  factory["rejectDupKeys"] = true;
  factory["stackLimit"] = 64;
  Json::Value result;
  std::istringstream input(
      std::string(reinterpret_cast<const char*>(body.data()), body.size()));
  if (!Json::parseFromStream(factory, input, &result, nullptr) ||
      !result.isObject()) {
    return std::nullopt;
  }
  return result;
}

// The video injector supplies encoded bitstreams. The session factory still
// needs to declare AVC, AV1 and HEVC capabilities before ICE/SDP negotiation.
class ExternalVideoEncoderFactory final : public VideoEncoderFactory {
 public:
  std::vector<SdpVideoFormat> GetSupportedFormats() const override {
    auto formats = builtin_->GetSupportedFormats();
#if defined(RTC_ENABLE_H265)
    formats.emplace_back("H265", CodecParameterMap{{"profile-id", "1"},
                                                   {"tier-flag", "0"},
                                                   {"level-id", "123"},
                                                   {"tx-mode", "SRST"}});
#endif
    return formats;
  }

  CodecSupport QueryCodecSupport(
      const SdpVideoFormat& format,
      std::optional<std::string> scalability_mode,
      std::optional<Resolution> resolution) const override {
    if (format.name == "H265") {
      return VideoEncoderFactory::QueryCodecSupport(format, scalability_mode,
                                                    resolution);
    }
    return builtin_->QueryCodecSupport(format, scalability_mode, resolution);
  }

  std::unique_ptr<VideoEncoder> Create(const Environment& env,
                                       const SdpVideoFormat& format) override {
    return builtin_->Create(env, format);
  }

 private:
  const std::unique_ptr<VideoEncoderFactory> builtin_ =
      CreateBuiltinVideoEncoderFactory();
};

struct CursorBoundary {
  uint64_t capture_us;
  uint64_t epoch;
  bool show_cursor;
  std::string shape;
};

std::optional<CursorBoundary> ParseCursorBoundary(const Json::Value& command) {
  if (!command["captureUs"].isUInt64() || !command["epoch"].isUInt64() ||
      !command["showCursor"].isBool()) {
    return std::nullopt;
  }
  auto capture_us = command["captureUs"].asUInt64();
  auto epoch = command["epoch"].asUInt64();
  auto show_cursor = command["showCursor"].asBool();
  if (!capture_us || capture_us > INT64_MAX || !epoch ||
      epoch > kMaxCursorEpoch)
    return std::nullopt;
  std::string shape;
  if (!show_cursor) {
    if (!command["shape"].isString())
      return std::nullopt;
    shape = command["shape"].asString();
    if (std::find(kCursorShapes.begin(), kCursorShapes.end(), shape) ==
        kCursorShapes.end()) {
      return std::nullopt;
    }
  }
  return CursorBoundary{capture_us, epoch, show_cursor, std::move(shape)};
}

class CursorBoundaryTransformer : public FrameTransformerInterface {
 public:
  void Remember(CursorBoundary boundary) {
    std::lock_guard lock(mutex_);
    pending_ = std::move(boundary);
  }

  bool MatchInput(uint64_t capture_us) {
    std::lock_guard lock(mutex_);
    auto boundary = std::exchange(pending_, std::nullopt);
    if (!boundary || boundary->capture_us != capture_us)
      return false;
    if (frames_.size() >= kMaxPendingCursorFrames)
      frames_.erase(frames_.begin());
    frames_.insert_or_assign(capture_us, std::move(*boundary));
    return true;
  }

  void RegisterTransformedFrameSinkCallback(
      scoped_refptr<TransformedFrameCallback> callback,
      uint32_t ssrc) override {
    std::lock_guard lock(mutex_);
    sinks_.insert_or_assign(ssrc, std::move(callback));
  }

  void UnregisterTransformedFrameSinkCallback(uint32_t ssrc) override {
    std::lock_guard lock(mutex_);
    sinks_.erase(ssrc);
  }

  void Transform(std::unique_ptr<TransformableFrameInterface> frame) override {
    auto rtp = frame->GetRtpTimestampInfo();
    auto* sent_tick = std::get_if<RtpTimestampWithOffset>(&rtp);
    auto time = frame->GetPresentationTimestamp();
    scoped_refptr<TransformedFrameCallback> sink;
    std::optional<CursorBoundary> boundary;
    {
      std::lock_guard lock(mutex_);
      if (auto found = sinks_.find(frame->GetSsrc()); found != sinks_.end())
        sink = found->second;
      if (sink && sent_tick && time && time->IsFinite() && time->us() > 0) {
        auto entry = frames_.extract(static_cast<uint64_t>(time->us()));
        if (!entry.empty() && entry.mapped().epoch > latest_applied_epoch_) {
          boundary = std::move(entry.mapped());
          latest_applied_epoch_ = boundary->epoch;
        }
      }
    }
    if (!sink)
      return;
    sink->OnTransformedFrame(std::move(frame));
    if (boundary) {
      Json::Value event;
      event["type"] = "cursor-mode-applied";
      event["epoch"] = Json::UInt64(boundary->epoch);
      event["showCursor"] = boundary->show_cursor;
      event["rtpTimestamp"] = Json::UInt(static_cast<uint32_t>(*sent_tick));
      if (!boundary->show_cursor)
        event["shape"] = std::move(boundary->shape);
      Emit(std::move(event));
    }
  }

 private:
  std::mutex mutex_;
  std::optional<CursorBoundary> pending_;
  std::map<uint64_t, CursorBoundary> frames_;
  std::map<uint32_t, scoped_refptr<TransformedFrameCallback>> sinks_;
  uint64_t latest_applied_epoch_ = 0;
};

class RemoteAnswerObserver : public SetRemoteDescriptionObserverInterface {
 public:
  explicit RemoteAnswerObserver(bool keep_current_session)
      : keep_current_session_(keep_current_session) {}

  void OnSetRemoteDescriptionComplete(RTCError error) override {
    // The browser may already have committed its answer. Leave our pending
    // offer available for a valid answer and keep the previous ICE path alive.
    if (!error.ok() && !keep_current_session_)
      Error("Native RTP could not apply the ICE answer.");
  }

 private:
  const bool keep_current_session_;
};

class LocalOfferObserver : public SetLocalDescriptionObserverInterface {
 public:
  LocalOfferObserver(std::string sdp, std::function<void(std::string)> publish)
      : sdp_(std::move(sdp)), publish_(std::move(publish)) {}
  void OnSetLocalDescriptionComplete(RTCError error) override {
    if (error.ok())
      publish_(std::move(sdp_));
    else
      Error("Native RTP could not apply its offer.");
  }

 private:
  std::string sdp_;
  std::function<void(std::string)> publish_;
};

class OfferObserver : public CreateSessionDescriptionObserver {
 public:
  OfferObserver(scoped_refptr<Pc> peer,
                std::function<void(std::string)> publish)
      : peer_(std::move(peer)), publish_(std::move(publish)) {}
  void OnSuccess(SessionDescriptionInterface* raw) override {
    std::unique_ptr<SessionDescriptionInterface> offer(raw);
    std::string sdp;
    if (!offer->ToString(&sdp)) {
      Error("Native RTP could not serialize its offer.");
      return;
    }
    peer_->SetLocalDescription(std::move(offer),
                               make_ref_counted<LocalOfferObserver>(
                                   std::move(sdp), std::move(publish_)));
  }
  void OnFailure(RTCError) override {
    Error("Native RTP could not create an offer.");
  }

 private:
  scoped_refptr<Pc> peer_;
  std::function<void(std::string)> publish_;
};

class EncodedRtpSender : public PeerConnectionObserver,
                         public DataChannelObserver {
 public:
  bool Start(const Json::Value& options, Thread* network, Thread* signaling) {
    const auto requested = options["codec"].asString();
    codec_ = requested == "av1"    ? kVideoCodecAV1
             : requested == "h264" ? kVideoCodecH264
             : requested == "h265" ? kVideoCodecH265
                                   : kVideoCodecGeneric;
    if (codec_ == kVideoCodecGeneric)
      return false;
    if (!options["width"].isUInt() || !options["height"].isUInt() ||
        !options["maxBitrate"].isUInt())
      return false;
    auto width = options["width"].asUInt(), height = options["height"].asUInt();
    if (!width || !height || width > 8192 || height > 8192)
      return false;
    width_ = static_cast<uint16_t>(width);
    height_ = static_cast<uint16_t>(height);
    factory_ = CreatePeerConnectionFactory(
        network, signaling, nullptr, CreateBuiltinAudioEncoderFactory(),
        CreateBuiltinAudioDecoderFactory(),
        std::make_unique<ExternalVideoEncoderFactory>(),
        CreateBuiltinVideoDecoderFactory(), nullptr, nullptr, nullptr,
        FieldTrials::Create(SenderFieldTrials()));
    if (!factory_)
      return false;
    Pc::RTCConfiguration config;
    config.sdp_semantics = SdpSemantics::kUnifiedPlan;
    config.bundle_policy = Pc::kBundlePolicyMaxBundle;
    config.continual_gathering_policy = Pc::GATHER_CONTINUALLY;
    config.ice_backup_candidate_pair_ping_interval = 1500;
    config.type = options["iceTransportPolicy"].asString() == "relay"
                      ? Pc::kRelay
                      : Pc::kAll;
    for (const Json::Value& entry : options["iceServers"]) {
      Pc::IceServer server;
      server.username = entry.get("username", "").asString();
      server.password = entry.get("credential", "").asString();
      const auto& urls = entry["urls"];
      if (urls.isString())
        server.urls.push_back(urls.asString());
      else
        for (const auto& url : urls)
          server.urls.push_back(url.asString());
      config.servers.push_back(std::move(server));
    }
    ice_servers_ = config.servers;
    auto result = factory_->CreatePeerConnectionOrError(
        config, PeerConnectionDependencies(this));
    if (!result.ok())
      return false;
    peer_ = result.MoveValue();
    diagnostic_logging_ = StartDiagnosticEventLog(peer_.get());
    RtpTransceiverInit init;
    init.direction = RtpTransceiverDirection::kSendOnly;
    init.stream_ids = {"babagan-screen"};
    auto video = peer_->AddTransceiver(MediaType::VIDEO, init);
    if (!video.ok())
      return false;
    auto video_transceiver = video.MoveValue();
    const auto name = CodecTypeToPayloadString(codec_);
    auto capabilities =
        factory_->GetRtpSenderCapabilities(MediaType::VIDEO).codecs;
    std::erase_if(capabilities, [&](const RtpCodecCapability& codec) {
      return codec.name != name && codec.name != "rtx";
    });
    if (std::none_of(capabilities.begin(), capabilities.end(),
                     [&](const auto& codec) { return codec.name == name; }))
      return false;
    if (!video_transceiver->SetCodecPreferences(capabilities).ok())
      return false;
    video_sender_ = video_transceiver->sender();
    video_ = video_sender_->CreateEncodedVideoFrameInjector(
        [] { Emit("keyframe", "source", "rtcp"); },
        [](int32_t allocated, int32_t available_outgoing) {
          // The capture helper expects a wire estimate and reserves its own
          // audio and RTP overhead. Prefer the total transport budget.
          const int32_t wire_estimate =
              available_outgoing > 0 ? available_outgoing : allocated;
          if (wire_estimate <= 0)
            return;
          Json::Value event;
          event["type"] = "estimated-bitrate";
          event["bitsPerSecond"] = wire_estimate;
          Emit(std::move(event));
        });
    if (!video_)
      return false;
    const auto cursor = options.get("cursorSeparation", false);
    if (cursor.isBool() && cursor.asBool()) {
      cursor_transformer_ = make_ref_counted<CursorBoundaryTransformer>();
      video_sender_->SetFrameTransformer(cursor_transformer_);
    }
    SetBitrate(options["maxBitrate"].asUInt());
    if (options["audio"].asBool()) {
      auto audio = peer_->AddTransceiver(MediaType::AUDIO, init);
      if (!audio.ok())
        return false;
      audio_ =
          audio.value()->sender()->CreateEncodedAudioFrameInjector(nullptr);
      if (!audio_)
        return false;
    }
    if (config.type == Pc::kAll && options["remoteControl"].asBool()) {
      DataChannelInit data;
      data.negotiated = true;
      data.id = kControlId;
      data.ordered = true;
      auto channel = peer_->CreateDataChannelOrError(kControlLabel, &data);
      if (!channel.ok())
        return false;
      channel_ = channel.MoveValue();
      channel_->RegisterObserver(this);
    }
    Offer(false);
    return true;
  }

  void Close() {
    if (channel_)
      channel_->UnregisterObserver();
    channel_ = nullptr;
    video_ = nullptr;
    audio_ = nullptr;
    if (cursor_transformer_) {
      video_sender_->SetFrameTransformer(nullptr);
      cursor_transformer_ = nullptr;
    }
    video_sender_ = nullptr;
    if (peer_ && diagnostic_logging_) {
      peer_->StopRtcEventLog();
      diagnostic_logging_ = false;
    }
    if (peer_)
      peer_->Close();
    peer_ = nullptr;
    factory_ = nullptr;
  }

  bool Command(const Json::Value& command) {
    const auto type = command["type"].asString();
    if (type == "answer") {
      const bool keep_current_session =
          peer_->current_remote_description() != nullptr;
      if (keep_current_session &&
          peer_->signaling_state() != Pc::kHaveLocalOffer)
        return true;
      auto answer =
          CreateSessionDescription(SdpType::kAnswer, command["sdp"].asString());
      if (!answer)
        return keep_current_session;
      peer_->SetRemoteDescription(
          std::move(answer),
          make_ref_counted<RemoteAnswerObserver>(keep_current_session));
      return true;
    }
    if (type == "candidate") {
      const auto& value = command["candidate"];
      if (value.isNull() || value["candidate"].asString().empty())
        return true;
      SdpParseError error;
      auto candidate = std::unique_ptr<IceCandidate>(CreateIceCandidate(
          value.get("sdpMid", "").asString(), value["sdpMLineIndex"].asInt(),
          value["candidate"].asString(), &error));
      if (candidate && (!direct_only_ || !candidate->candidate().is_relay()))
        peer_->AddIceCandidate(candidate.get());
      return true;
    }
    if (type == "bitrate" && command["maxBitrate"].isUInt()) {
      SetBitrate(command["maxBitrate"].asUInt());
      return true;
    }
    if (type == "cursor-boundary") {
      if (cursor_transformer_) {
        if (auto boundary = ParseCursorBoundary(command)) {
          cursor_transformer_->Remember(std::move(*boundary));
        }
      }
      return true;
    }
    if (type == "control") {
      if (!channel_ || channel_->state() != DataChannelInterface::kOpen)
        return true;
      const auto message = command["message"].asString();
      if (message.size() <= 2048)
        channel_->Send(DataBuffer(message));
      return true;
    }
    if (type == "restart-ice") {
      Restart(command.get("directOnly", false).asBool());
      return true;
    }
    return false;
  }

  void Media(uint8_t tag, uint64_t capture_us, std::span<const uint8_t> data) {
    if (data.empty() || capture_us == 0 || capture_us > INT64_MAX)
      return;
    if (tag == 'A' && audio_ && data.size() <= 4096) {
      audio_->InjectFrame(CreateOutgoingAudioFrame(
          TransformableAudioFrameInterface::FrameType::kAudioFrameSpeech,
          PayloadType(111), ToRtpTime(capture_us, 48000), data.data(),
          data.size(), std::nullopt, 0, {}, "audio/opus", std::nullopt,
          std::nullopt));
    } else if (video_ && (tag == 'V' || tag == 'K')) {
      const auto kind = tag == 'K' ? VideoFrameType::kVideoFrameKey
                                   : VideoFrameType::kVideoFrameDelta;
      std::optional<Timestamp> cursor_time;
      if (cursor_transformer_ && cursor_transformer_->MatchInput(capture_us)) {
        cursor_time = Timestamp::Micros(static_cast<int64_t>(capture_us));
      }
      video_->InjectFrame(CreateOutgoingVideoFrame(
          kind, PayloadType::NotSet(), ToRtpTime(capture_us, 90000), data,
          std::nullopt, {}, codec_, cursor_time, width_, height_));
    }
  }

 private:
  bool OnDirectRoute() const {
    return !local_candidate_.empty() && !remote_candidate_.empty() &&
           local_candidate_ != "relay" && remote_candidate_ != "relay";
  }

  void Restart(bool direct_only) {
    if (peer_->signaling_state() != Pc::kStable ||
        (direct_only &&
         (state_ != Pc::PeerConnectionState::kConnected || !OnDirectRoute()))) {
      return;
    }
    auto config = peer_->GetConfiguration();
    config.servers = ice_servers_;
    if (direct_only) {
      for (auto& server : config.servers) {
        std::erase_if(server.urls, [](const auto& url) {
          return !url.starts_with("stun:") && !url.starts_with("stuns:");
        });
      }
      std::erase_if(config.servers,
                    [](const auto& server) { return server.urls.empty(); });
    }
    if (!peer_->SetConfiguration(config).ok())
      return;
    direct_only_ = direct_only;
    Offer(true);
  }

  void Offer(bool restart) {
    offer_sent_ = false;
    pending_candidates_.clear();
    if (restart)
      peer_->RestartIce();
    auto observer =
        make_ref_counted<OfferObserver>(peer_, [this](std::string sdp) {
          const auto media = sdp.find("\r\nm=");
          if (media == std::string::npos) {
            Error("Native RTP has no media in its offer.");
            return;
          }
          std::string attributes = kLibwebrtcSdpAttribute;
          if (cursor_transformer_)
            attributes += kCursorSdpAttribute;
          sdp.insert(media + 2, attributes);
          Emit("offer", "sdp", std::move(sdp));
          offer_sent_ = true;
          for (auto& candidate : pending_candidates_)
            Emit(std::move(candidate));
          pending_candidates_.clear();
        });
    peer_->CreateOffer(observer.get(), Pc::RTCOfferAnswerOptions());
  }

  void PublishCandidate(Json::Value event) {
    if (offer_sent_)
      Emit(std::move(event));
    else if (pending_candidates_.size() < kMaxQueuedCandidates)
      pending_candidates_.push_back(std::move(event));
  }

  void SetBitrate(uint32_t bps) {
    if (bps < 100000 || bps > 200000000)
      return;
    auto params = video_sender_->GetParameters();
    if (params.encodings.empty())
      return;
    params.encodings.front().max_bitrate_bps = static_cast<int>(bps);
    video_sender_->SetParameters(params);
  }

  void OnSignalingChange(Pc::SignalingState) override {}
  void OnDataChannel(scoped_refptr<DataChannelInterface> channel) override {
    channel->Close();
  }
  void OnStateChange() override {
    Emit("control-state", "state",
         DataChannelInterface::DataStateString(channel_->state()));
  }
  void OnMessage(const DataBuffer& data) override {
    if (!data.binary && data.data.size() <= 2048) {
      Emit("control", "message",
           std::string(reinterpret_cast<const char*>(data.data.data()),
                       data.data.size()));
    }
  }

  void OnIceCandidate(const IceCandidate* candidate) override {
    Json::Value event, row;
    event["type"] = "candidate";
    row["candidate"] = candidate->ToString();
    row["sdpMid"] = candidate->sdp_mid();
    row["sdpMLineIndex"] = candidate->sdp_mline_index();
    row["usernameFragment"] = candidate->candidate().username();
    event["candidate"] = std::move(row);
    PublishCandidate(std::move(event));
  }
  void OnConnectionChange(Pc::PeerConnectionState state) override {
    state_ = state;
    ReportState();
  }
  void OnStandardizedIceConnectionChange(
      Pc::IceConnectionState state) override {
    ice_ = state;
    ReportState();
  }
  void OnIceGatheringChange(Pc::IceGatheringState state) override {
    gathering_ = state;
    if (state == Pc::kIceGatheringComplete) {
      Json::Value event;
      event["type"] = "candidate";
      event["candidate"] = Json::Value();
      PublishCandidate(std::move(event));
    }
    ReportState();
  }
  void OnIceSelectedCandidatePairChanged(
      const CandidatePairChangeEvent& event) override {
    const auto& pair = event.selected_candidate_pair;
    local_candidate_ = std::string(IceCandidateTypeToString(pair.local.type()));
    remote_candidate_ =
        std::string(IceCandidateTypeToString(pair.remote.type()));
    family_ = pair.remote.address().family() == AF_INET6 ? "IPv6" : "IPv4";
    ReportState();
  }

  void ReportState() {
    Json::Value event;
    event["type"] = "state";
    event["connectionState"] = std::string(Pc::AsString(state_));
    event["iceConnectionState"] = std::string(Pc::AsString(ice_));
    event["iceGatheringState"] = std::string(Pc::AsString(gathering_));
    event["direct"] = OnDirectRoute();
    if (!local_candidate_.empty())
      event["localCandidateType"] = local_candidate_;
    if (!remote_candidate_.empty())
      event["remoteCandidateType"] = remote_candidate_;
    if (!family_.empty())
      event["selectedAddressFamily"] = family_;
    Emit(std::move(event));
  }

  scoped_refptr<PeerConnectionFactoryInterface> factory_;
  scoped_refptr<Pc> peer_;
  scoped_refptr<DataChannelInterface> channel_;
  scoped_refptr<RtpSenderInterface> video_sender_;
  scoped_refptr<EncodedVideoFrameInjectorInterface> video_;
  scoped_refptr<EncodedAudioFrameInjectorInterface> audio_;
  scoped_refptr<CursorBoundaryTransformer> cursor_transformer_;
  VideoCodecType codec_ = kVideoCodecGeneric;
  uint16_t width_ = 0, height_ = 0;
  Pc::PeerConnectionState state_ = Pc::PeerConnectionState::kNew;
  Pc::IceConnectionState ice_ = Pc::kIceConnectionNew;
  Pc::IceGatheringState gathering_ = Pc::kIceGatheringNew;
  std::string local_candidate_, remote_candidate_, family_;
  std::vector<Pc::IceServer> ice_servers_;
  bool direct_only_ = false;
  bool diagnostic_logging_ = false;
  bool offer_sent_ = false;
  std::vector<Json::Value> pending_candidates_;
};

int RunSender() {
  auto network = Thread::CreateWithSocketServer();
  auto signaling = Thread::Create();
  if (!network->Start() || !signaling->Start())
    return 1;
  EncodedRtpSender sender;
  bool started = false;
  int exit_code = 0;
  std::array<uint8_t, 4> header{};
  while (std::cin.read(reinterpret_cast<char*>(header.data()), header.size())) {
    const auto size = ReadBigEndian(header);
    if (size < 2 || size > kMaxFrameBytes + 9) {
      exit_code = 1;
      break;
    }
    std::vector<uint8_t> payload(static_cast<size_t>(size));
    if (!std::cin.read(reinterpret_cast<char*>(payload.data()), size)) {
      exit_code = 1;
      break;
    }
    const auto body = std::span<const uint8_t>(payload).subspan(1);
    if (payload.front() == 'J') {
      const auto command = ReadJson(body);
      if (!command) {
        exit_code = 1;
        break;
      }
      const bool ok = signaling->BlockingCall([&] {
        if (started)
          return sender.Command(*command);
        started = (*command)["type"].asString() == "start" &&
                  sender.Start(*command, network.get(), signaling.get());
        return started;
      });
      if (!ok) {
        exit_code = 1;
        break;
      }
    } else if (started && body.size() > 8) {
      sender.Media(payload.front(), ReadBigEndian(body.first(8)),
                   body.subspan(8));
    }
  }
  if (exit_code)
    Error("Native libwebrtc RTP command failed.");
  signaling->BlockingCall([&] { sender.Close(); });
  return exit_code;
}
}  // namespace

int main(int argc, char** argv) {
  if (argc == 2 && std::string_view(argv[1]) == "--probe") {
    const auto formats = ExternalVideoEncoderFactory().GetSupportedFormats();
    Json::Value result;
    result["codecs"] = Json::Value(Json::arrayValue);
    result["gpuCodecs"] = Json::Value(Json::arrayValue);
    for (auto codec : {kVideoCodecAV1, kVideoCodecH265, kVideoCodecH264}) {
      const std::string name = CodecTypeToPayloadString(codec);
      if (std::any_of(formats.begin(), formats.end(), [&](const auto& format) {
            return format.name == name;
          })) {
        result["codecs"].append(codec == kVideoCodecAV1    ? "av1"
                                : codec == kVideoCodecH265 ? "h265"
                                                           : "h264");
      }
    }
    Emit(std::move(result));
    return 0;
  }
  _setmode(_fileno(stdin), _O_BINARY);
  WSADATA sockets;
  if (WSAStartup(MAKEWORD(2, 2), &sockets) != 0)
    return 1;
  if (!InitializeSSL()) {
    WSACleanup();
    return 1;
  }
  const int result = RunSender();
  CleanupSSL();
  WSACleanup();
  return result;
}
