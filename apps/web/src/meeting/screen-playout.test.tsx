import { expect, it } from 'vitest';
import { ScreenPlayout } from './screen-playout.js';
import { inspectP2pMediaHealth } from './p2p-media-health.js';

function sample(step: number, skew = 0, lost = 0, audioLoss = 0) {
  const now = step * 1000;
  const stats = [
    {id:'transport',type:'transport',selectedCandidatePairId:'p'},
    {id:'p',type:'candidate-pair',state:'succeeded',localCandidateId:'l',remoteCandidateId:'r'},
    {id:'l',type:'local-candidate',candidateType:'host'},
    {id:'r',type:'remote-candidate',candidateType:'host'},
    {id:'audio',type:'inbound-rtp',kind:'audio',ssrc:20,packetsLost:audioLoss,estimatedPlayoutTimestamp:100_000 + now},
    {id:'video',type:'inbound-rtp',kind:'video',ssrc:10,estimatedPlayoutTimestamp:100_000 + now + skew,
      jitter:.003,nackCount:0,packetsReceived:step*100,packetsLost:lost,framesDecoded:step*60}
  ];
  return inspectP2pMediaHealth(new Map(stats.map(s=>[s.id,{...s,timestamp:now}])) as unknown as RTCStatsReport);
}

function setup(android = false) {
  const playout = new ScreenPlayout(android);
  const video = {track:{kind:'video'},jitterBufferTarget:null as number|null};
  const audio = {track:{kind:'audio'},jitterBufferTarget:null as number|null};
  playout.attach(video as RTCRtpReceiver);
  playout.attach(audio as RTCRtpReceiver);
  return {playout, delays:()=>[video.jitterBufferTarget,audio.jitterBufferTarget]};
}

it('keeps the desktop delay policy independent of Android RTX accounting and high RTT', () => {
  const { playout, delays } = setup();
  for (let i = 1; i <= 5; i++) {
    const health = sample(i);
    health.iceRoundTripTimeMs = 500;
    health.inboundVideo!.retransmittedPackets = i * 8;
    playout.observe(false, health, 1000 * i);
    expect(delays()).toEqual([100, 100]);
  }
  const damaged = sample(6, 0, 9);
  damaged.iceRoundTripTimeMs = 500;
  playout.observe(false, damaged, 6000);
  expect(delays()).toEqual([140, 140]);
  playout.setControl(true, 6100);
  expect(delays()).toEqual([80, 80]);
});

it('allows one bounded Android RTX round trip even with zero residual loss and resets on route change', () => {
  const { playout, delays } = setup(true);
  for (let i = 1; i <= 3; i++) {
    const health = sample(i);
    health.iceRoundTripTimeMs = i === 2 ? 165 : 500;
    health.inboundVideo!.retransmittedPackets = i * 8;
    playout.observe(false, health, 1000 * i);
    expect(delays()).toEqual(i === 1 ? [100, 100] : i === 2 ? [180, 180] : [220, 220]);
  }
  playout.setControl(true, 3100);
  expect(playout.interactiveRepairMs).toBe(100);
  expect(delays()).toEqual([80, 80]);
  const switched = sample(4);
  switched.pairCounterId = 'other';
  playout.observe(false, switched, 4000);
  expect(delays()).toEqual([100, 100]);
});

it('permits only one bounded video lead during healthy, granted control and cancels it on drift',()=>{
  const {playout,delays}=setup();
  for(let n=1;n<=5;n++) playout.observe(false,sample(n),1000*n);
  expect(delays()).toEqual([100,100]);
  for(let n=6;n<=10;n++) playout.observe(true,sample(n),1000*n);
  expect(delays()).toEqual([29,45]);
  playout.observe(true,sample(11,35),11000);
  expect(delays()).toEqual([45,45]);
  for(let n=12;n<=16;n++) playout.observe(true,sample(n),1000*n);
  expect(delays()).toEqual([29,45]);
  playout.observe(true,sample(17,0,8),17000);
  expect(delays()).toEqual([80,80]);
  playout.setControl(false,17001);
  expect(delays()).toEqual([140,140]);
  playout.observe(false,sample(24,0,8),24000);
  expect(delays()).toEqual([100,100]);
  playout.reset();
  expect(delays()).toEqual([null,null]);
});

it('drops the lead immediately on a lost sound packet, track replacement, stale or missing clock', () => {
  for (const change of ['audio', 'video', 'stale', 'missing', 'retransmissions']) {
    const {playout, delays} = setup();
    for (let n=1; n<=5; n++) playout.observe(true, sample(n), n*1000);
    expect(delays()).toEqual([29,45]);
    const next = sample(6, 0, 0, change === 'audio' ? 1 : 0);
    if (change === 'video') next.inboundVideo!.ssrc++;
    if (change === 'stale') next.inboundVideo!.timestamp = 5000;
    if (change === 'missing') next.inboundVideo = undefined;
    if (change === 'retransmissions') next.inboundVideo!.nackCount = 15;
    playout.observe(true, next, 6000);
    const [video, audio] = delays();
    expect(video, change).toBe(audio);
  }
});

it('uses a fixed extra repair margin only for repeated loss while watching and releases it in steps', () => {
  const {playout, delays} = setup();
  for (let i = 1; i <= 120; i++) {
    playout.observe(false, sample(i, 0, i*12), i*1000);
    const target = i === 1 ? 100 : i === 2 ? 140 : 180;
    expect(delays()).toEqual([target, target]);
  }
  playout.setControl(true, 120010);
  expect(delays()).toEqual([80, 80]);
  playout.setControl(false, 120020);
  expect(delays()).toEqual([140, 140]);
  for (let i = 121; i <= 131; i++) playout.observe(false, sample(i, 0, 1440), i*1000);
  expect(delays()).toEqual([100,100]);
});

it('backs off on real queue growth even under loss, ignoring old cumulative delays after recovery', () => {
  const {playout, delays} = setup();
  let delaySeconds = 0;
  for (let i=1; i<=18; i++) {
    const h = sample(i, 0, Math.min(i, 6)*20);
    const frames = i < 5 || i >= 8 ? 60 : 3;
    delaySeconds += frames * (i < 5 ? .15 : i < 8 ? 1 : .08);
    const emitted = i < 5 ? i * 60 : i < 8 ? 240+(i-4)*3 : 249+(i-7)*60;
    Object.assign(h.inboundVideo!, { jitterBufferDelay: delaySeconds, jitterBufferEmittedCount: emitted });
    playout.observe(false,h,1000*i);
    if (i === 4) expect(delays()).toEqual([180,180]);
    if (i >= 5 && i <= 10) expect(delays()).toEqual([60,60]);
  }
  expect(delays()).toEqual([100,100]);
});

it('does not transfer extra buffering across an ICE route or a track change', () => {
  const {playout, delays} = setup();
  for (let i=1; i<=5; i++) playout.observe(false, sample(i,0,i*10),1000*i);
  const clean = sample(6);
  clean.pairId = 'new pair';
  playout.observe(false,clean,6000);
  expect(delays()).toEqual([100,100]);
});

it('restores both original values if one receiver rejects a paired hint',()=>{
  const {playout,delays}=setup();
  playout.attach({track:{kind:'audio'}, set jitterBufferTarget(_value:number){throw Error('unsupported');}} as RTCRtpReceiver);
  expect(delays()).toEqual([null,null]);
});
