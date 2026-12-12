use crate::detection::{FileAnalysis, FileFormat, MAX_HEADER_ENTRIES};

/// Read bounded container headers without decoding or copying audio samples.
pub fn analyze_audio(data: &[u8], analysis: &mut FileAnalysis) {
    let data = crate::detection::audio_payload(data);
    match analysis.format {
        FileFormat::Wav => wav(data, analysis),
        FileFormat::Flac => flac(data, analysis),
        FileFormat::Aiff => aiff(data, analysis),
        FileFormat::Ac3 => ac3(data, analysis),
        FileFormat::Mp3 | FileFormat::Mp2 => mpeg_audio(data, analysis),
        FileFormat::Opus | FileFormat::Ogg => ogg(data, analysis),
        FileFormat::Au if data.len() >= 24 => {
            let read = |i| u32::from_be_bytes(data[i..i + 4].try_into().unwrap());
            let encoding = read(12);
            let bits = match encoding {
                2 => 8,
                3 => 16,
                4 => 24,
                5 | 6 => 32,
                7 => 64,
                _ => 0,
            };
            sample_info(
                analysis,
                read(16),
                read(20),
                bits,
                matches!(encoding, 6 | 7),
            );
        }
        FileFormat::Caf if data.len() >= 52 && &data[8..12] == b"desc" => {
            let rate = f64::from_be_bytes(data[20..28].try_into().unwrap());
            let channels = u32::from_be_bytes(data[44..48].try_into().unwrap());
            let bits = if &data[28..32] == b"lpcm" {
                u32::from_be_bytes(data[48..52].try_into().unwrap())
            } else {
                0
            };
            if (1.0..=u32::MAX as f64).contains(&rate) {
                sample_info(
                    analysis,
                    rate.round() as u32,
                    channels,
                    bits,
                    data[35] & 1 != 0,
                );
            }
        }
        FileFormat::Tta if data.len() >= 22 => {
            let rate = u32::from_le_bytes(data[10..14].try_into().unwrap());
            let channels = u16::from_le_bytes([data[6], data[7]]);
            let bits = u16::from_le_bytes([data[8], data[9]]);
            sample_info(analysis, rate, channels.into(), bits.into(), data[4] == 3);
            let samples = u32::from_le_bytes(data[14..18].try_into().unwrap());
            analysis.duration_ms = (u64::from(samples) * 1000).checked_div(rate.into());
        }
        FileFormat::WavPack if data.len() >= 32 => wavpack(data, analysis),
        // ADTS describes only the AAC core. SBR/PS can change the decoded
        // sample rate/channel count, so leave these unknown without probing.
        _ => {}
    }
}

fn sample_info(analysis: &mut FileAnalysis, rate: u32, channels: u32, bits: u32, float: bool) {
    analysis.sample_rate = (rate > 0).then_some(rate);
    analysis.channels = u16::try_from(channels).ok().filter(|n| *n > 0);
    if (1..=64).contains(&bits) {
        analysis.bit_depth = Some(bits as u8);
        analysis.audio_sample_format = Some(if float { "float" } else { "integer" }.into());
    }
}

fn wavpack(data: &[u8], analysis: &mut FileAnalysis) {
    let flags = u32::from_le_bytes(data[24..28].try_into().unwrap());
    if flags & 0x8000_0000 != 0 {
        return; // DSD blocks do not have ordinary PCM sampling rates.
    }
    let rates = [
        6000, 8000, 9600, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 64000, 88200,
        96000, 192000,
    ];
    let rate = rates
        .get(((flags >> 23) & 15) as usize)
        .copied()
        .unwrap_or(0);
    // Multiple blocks can represent one multichannel frame.
    let channels = if flags & 0x1800 != 0x1800 {
        0
    } else if flags & 4 != 0 && flags & 0x4000_0000 == 0 {
        1
    } else {
        2
    };
    let bits = (8 * ((flags & 3) + 1)).saturating_sub((flags >> 13) & 31);
    sample_info(analysis, rate, channels, bits, flags & 0x80 != 0);
}

fn ac3(data: &[u8], analysis: &mut FileAnalysis) {
    if data.len() < 8 || !data.starts_with(&[0x0b, 0x77]) || data[5] >> 3 > 10 {
        return;
    }
    let mode = data[6] >> 5;
    let mut bit = 51usize;
    if mode & 1 != 0 && mode != 1 {
        bit += 2;
    }
    if mode & 4 != 0 {
        bit += 2;
    }
    if mode == 2 {
        bit += 2;
    }
    let lfe = (data[bit / 8] >> (7 - bit % 8)) & 1;
    analysis.channels = Some([2, 1, 2, 3, 3, 4, 4, 5][mode as usize] + u16::from(lfe));
    analysis.sample_rate = [48000, 44100, 32000]
        .get((data[4] >> 6) as usize)
        .map(|rate| rate >> (data[5] >> 3).saturating_sub(8));
}

fn mpeg_audio(data: &[u8], analysis: &mut FileAnalysis) {
    if data.len() < 4 || data[0] != 0xff || data[1] & 0xe0 != 0xe0 {
        return;
    }
    let version = (data[1] >> 3) & 3;
    if version == 1 {
        return;
    }
    analysis.sample_rate = [44100, 48000, 32000]
        .get(((data[2] >> 2) & 3) as usize)
        .map(|rate| {
            rate >> match version {
                3 => 0,
                2 => 1,
                _ => 2,
            }
        });
    analysis.channels = Some(if data[3] >> 6 == 3 { 1 } else { 2 });
}

fn ogg(data: &[u8], analysis: &mut FileAnalysis) {
    let Some(packet) = crate::detection::probe_ogg(data).audio_header else {
        return;
    };
    if packet.starts_with(b"OpusHead") && packet.len() >= 19 {
        // Opus decodes at 48 kHz regardless of its informational input rate.
        sample_info(analysis, 48000, packet[9].into(), 0, false);
    } else if packet.starts_with(b"\x01vorbis") && packet.len() >= 16 {
        let rate = u32::from_le_bytes(packet[12..16].try_into().unwrap());
        sample_info(analysis, rate, packet[11].into(), 0, false);
    }
}

fn wav(data: &[u8], analysis: &mut FileAnalysis) {
    let mut offset = 12usize;
    let mut byte_rate = None;
    let mut sample_bytes = None;
    let mut rf64_bytes = None;
    for _ in 0..MAX_HEADER_ENTRIES {
        let Some(header) = data.get(offset..offset.saturating_add(8)) else {
            break;
        };
        let length = u32::from_le_bytes(header[4..8].try_into().unwrap()) as usize;
        let start = offset + 8;
        if &header[..4] == b"data" {
            sample_bytes = if length == u32::MAX as usize {
                rf64_bytes
            } else {
                Some(length as u64)
            };
            break;
        }
        let Some(body) = start
            .checked_add(length)
            .and_then(|end| data.get(start..end))
        else {
            break;
        };
        if &header[..4] == b"ds64" && body.len() >= 24 {
            rf64_bytes = Some(u64::from_le_bytes(body[8..16].try_into().unwrap()));
        }
        if &header[..4] == b"fmt " && body.len() >= 16 {
            let mut tag = u16::from_le_bytes(body[..2].try_into().unwrap());
            let channels = u16::from_le_bytes(body[2..4].try_into().unwrap());
            let rate = u32::from_le_bytes(body[4..8].try_into().unwrap());
            byte_rate = Some(u32::from_le_bytes(body[8..12].try_into().unwrap()));
            let mut bits = u16::from_le_bytes(body[14..16].try_into().unwrap());
            if tag == 0xfffe && body.len() >= 40 {
                let valid_bits = u16::from_le_bytes(body[18..20].try_into().unwrap());
                if valid_bits > 0 && valid_bits <= bits {
                    bits = valid_bits;
                }
                tag = u16::from_le_bytes(body[24..26].try_into().unwrap());
            }
            let bits = if matches!(tag, 1 | 3) { bits } else { 0 };
            sample_info(analysis, rate, channels.into(), bits.into(), tag == 3);
        }
        let Some(next) = start
            .checked_add(length)
            .and_then(|end| end.checked_add(length & 1))
        else {
            break;
        };
        offset = next;
    }
    if let (Some(bytes), Some(rate)) = (sample_bytes, byte_rate.filter(|rate| *rate > 0)) {
        analysis.duration_ms = bytes.checked_mul(1000).map(|bytes| bytes / u64::from(rate));
    }
}

fn flac(data: &[u8], analysis: &mut FileAnalysis) {
    let mut offset = 4usize;
    for _ in 0..MAX_HEADER_ENTRIES {
        let Some(header) = data.get(offset..offset.saturating_add(4)) else {
            break;
        };
        let length =
            (usize::from(header[1]) << 16) | (usize::from(header[2]) << 8) | usize::from(header[3]);
        let Some(end) = offset
            .checked_add(4)
            .and_then(|start| start.checked_add(length))
        else {
            break;
        };
        let Some(body) = data.get(offset + 4..end) else {
            break;
        };
        if header[0] & 0x7f == 0 && body.len() == 34 {
            let packed = u64::from_be_bytes(body[10..18].try_into().unwrap());
            let rate = (packed >> 44) as u32;
            analysis.sample_rate = (rate > 0).then_some(rate);
            analysis.channels = Some(((packed >> 41) & 7) as u16 + 1);
            analysis.bit_depth = Some(((packed >> 36) & 31) as u8 + 1);
            analysis.audio_sample_format = Some("integer".into());
            let samples = packed & 0x0000_000f_ffff_ffff;
            if rate > 0 && samples > 0 {
                analysis.duration_ms = Some(samples * 1000 / u64::from(rate));
            }
            break;
        }
        if header[0] & 0x80 != 0 {
            break;
        }
        offset = end;
    }
}

fn aiff(data: &[u8], analysis: &mut FileAnalysis) {
    let mut offset = 12usize;
    for _ in 0..MAX_HEADER_ENTRIES {
        let Some(header) = data.get(offset..offset.saturating_add(8)) else {
            break;
        };
        let length = u32::from_be_bytes(header[4..8].try_into().unwrap()) as usize;
        let Some(end) = offset
            .checked_add(8)
            .and_then(|start| start.checked_add(length))
        else {
            break;
        };
        let Some(body) = data.get(offset + 8..end) else {
            break;
        };
        if &header[..4] == b"COMM" && body.len() >= 18 {
            let channels = u16::from_be_bytes(body[..2].try_into().unwrap());
            analysis.channels = (channels > 0).then_some(channels);
            let samples = u32::from_be_bytes(body[2..6].try_into().unwrap());
            analysis.bit_depth =
                u8::try_from(u16::from_be_bytes(body[6..8].try_into().unwrap())).ok();
            let exponent = u16::from_be_bytes(body[8..10].try_into().unwrap());
            let mantissa = u64::from_be_bytes(body[10..18].try_into().unwrap());
            let rate = mantissa as f64 * 2f64.powi(i32::from(exponent & 0x7fff) - 16383 - 63);
            if exponent & 0x8000 == 0 && rate.is_finite() && (1.0..=u32::MAX as f64).contains(&rate)
            {
                let rate = rate.round() as u32;
                analysis.sample_rate = Some(rate);
                analysis.duration_ms = Some(u64::from(samples) * 1000 / u64::from(rate));
            }
            let codec = body.get(18..22);
            analysis.audio_sample_format =
                if matches!(codec, Some(b"fl32" | b"FL32" | b"fl64" | b"FL64")) {
                    Some("float".into())
                } else if data.get(8..12) == Some(b"AIFF")
                    || matches!(codec, Some(b"NONE" | b"twos" | b"sowt"))
                {
                    Some("integer".into())
                } else {
                    None
                };
            break;
        }
        let Some(next) = end.checked_add(length & 1) else {
            break;
        };
        offset = next;
    }
}
