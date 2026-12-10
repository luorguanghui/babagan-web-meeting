"""Capability negotiation for native Reed–Solomon RTP repair."""

ELEMENT = 'rtpbabaganrsfec'
MEDIA_PAYLOAD = '96'
FEC_PAYLOAD = 126
FEC_PAYLOAD_TEXT = str(FEC_PAYLOAD)
FEC_RTPMAP = f'a=rtpmap:{FEC_PAYLOAD} BABAGAN-RS-FEC/90000'
FEC_ATTRIBUTE = 'a=x-babagan-rs-fec:1'
MTU_RESERVE = 20
REPAIR_GRACE_MS = 10
REPAIR_REORDER_PACKETS = 12  # Matches MAX_DATA_SYMBOLS in the RTP repair codec.


def video_section(sdp):
    lines = sdp.splitlines(keepends=True)
    start = next((i for i, line in enumerate(lines) if line.startswith('m=')), len(lines))
    if start == len(lines):
        return lines, start, start
    fields = lines[start].split()
    if (len(fields) < 4 or fields[0] != 'm=video' or fields[1] == '0'
            or fields[2] != 'UDP/TLS/RTP/SAVPF' or MEDIA_PAYLOAD not in fields[3:]):
        return lines, start, start
    end = next((i for i in range(start + 1, len(lines)) if lines[i].startswith('m=')), len(lines))
    return lines, start, end


def has_fec(sdp):
    lines, start, end = video_section(sdp)
    if start == end:
        return False
    attributes = {line.rstrip('\r\n') for line in lines[start + 1:end]}
    return FEC_PAYLOAD_TEXT in lines[start].split()[3:] and {FEC_RTPMAP, FEC_ATTRIBUTE} <= attributes


def advertise_fec(sdp):
    lines, start, end = video_section(sdp)
    if start == end or any(FEC_PAYLOAD_TEXT in line.split()[3:] for line in lines if line.startswith('m=')):
        return sdp
    newline = '\r\n' if lines[start].endswith('\r\n') else '\n'
    lines[start] = lines[start].rstrip('\r\n') + f' {FEC_PAYLOAD}' + newline
    lines[start + 1:start + 1] = [
        FEC_RTPMAP + newline,
        f'a=rtcp-fb:{FEC_PAYLOAD} transport-cc' + newline,
        FEC_ATTRIBUTE + newline,
    ]
    return ''.join(lines)


def confirm_fec(sdp):
    lines, start, end = video_section(sdp)
    if start == end or FEC_PAYLOAD_TEXT not in lines[start].split()[3:]:
        return sdp
    attributes = {line.rstrip('\r\n') for line in lines[start + 1:end]}
    if FEC_RTPMAP not in attributes or FEC_ATTRIBUTE in attributes:
        return sdp
    newline = '\r\n' if lines[start].endswith('\r\n') else '\n'
    lines.insert(start + 1, FEC_ATTRIBUTE + newline)
    return ''.join(lines)
