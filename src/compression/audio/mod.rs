mod ffmpeg;

pub use ffmpeg::*;

use crate::config::{CompressionConfig, OutputFormat};
use crate::detection::{FileAnalysis, FileFormat};
use crate::error::{CompressionError, Result};

pub async fn compress_audio(
    data: &[u8],
    analysis: &FileAnalysis,
    config: &CompressionConfig,
) -> Result<Vec<u8>> {
    if !is_ffmpeg_available() {
        return Err(CompressionError::FfmpegUnavailable);
    }

    let defaults = crate::config::FfmpegConfig::default();
    let ffmpeg_cfg = config.ffmpeg.as_ref().unwrap_or(&defaults);

    let args = build_audio_args(analysis, config, ffmpeg_cfg)?;

    Ok(encode_media(data, &args)
        .await?
        .unwrap_or_else(|| data.to_vec()))
}

pub(crate) fn build_audio_args(
    analysis: &FileAnalysis,
    config: &CompressionConfig,
    ffmpeg_cfg: &crate::config::FfmpegConfig,
) -> Result<Vec<String>> {
    let mut args = Vec::with_capacity(24 + ffmpeg_cfg.extra_flags.len());

    let output = super::media_output(
        analysis,
        config.output_format,
        ffmpeg_cfg.audio_codec.as_deref() == Some("copy"),
    )?;
    let codec = match output {
        OutputFormat::Mp3 => "libmp3lame",
        OutputFormat::Mp2 => "mp2",
        OutputFormat::Aac | OutputFormat::M4a => "aac",
        OutputFormat::Opus => "libopus",
        OutputFormat::Ogg => "libvorbis",
        OutputFormat::Flac => "flac",
        OutputFormat::WavPack => "wavpack",
        OutputFormat::Tta => "tta",
        OutputFormat::Wav => pcm_codec(analysis, false),
        OutputFormat::Aiff | OutputFormat::Au | OutputFormat::Caf => pcm_codec(analysis, true),
        OutputFormat::Ac3 => "ac3",
        OutputFormat::Eac3 => "eac3",
        OutputFormat::Wma => "wmav2",
        OutputFormat::Amr => "libopencore_amrnb",
        _ => {
            return Err(CompressionError::InvalidConfig {
                field: "output_format".into(),
                reason: "audio output requires an audio format".into(),
            })
        }
    };
    let codec = ffmpeg_cfg.audio_codec.as_deref().unwrap_or(codec);
    validate_audio_precision(analysis, ffmpeg_cfg, codec)?;
    args.extend([
        "-map".into(),
        "0:a:0".into(),
        "-vn".into(),
        "-c:a".into(),
        codec.into(),
    ]);

    append_audio_encoding_args(&mut args, analysis, config, ffmpeg_cfg, codec);

    append_trim_args(&mut args, config);
    if !config.preserve_metadata {
        args.extend(["-map_metadata".into(), "-1".into()]);
        args.extend(["-map_chapters".into(), "-1".into()]);
    }
    args.extend(["-f".into(), output.extension().into()]);
    if output == OutputFormat::M4a {
        args.extend(["-movflags".into(), "+faststart".into()]);
    }
    args.extend_from_slice(&ffmpeg_cfg.extra_flags);
    Ok(args)
}

pub(crate) fn validate_audio_precision(
    analysis: &FileAnalysis,
    ffmpeg_cfg: &crate::config::FfmpegConfig,
    codec: &str,
) -> Result<()> {
    let maximum_channels = match codec {
        "libmp3lame" | "mp3" | "mp2" | "wmav1" | "wmav2" => Some(2),
        "libopencore_amrnb" => Some(1),
        "ac3" | "ac3_fixed" | "eac3" => Some(6),
        "libopus" => Some(8),
        _ => None,
    };
    let explicit_channels = ffmpeg_cfg
        .extra_flags
        .windows(2)
        .any(|pair| pair[0].split(':').next() == Some("-ac"));
    if !explicit_channels
        && maximum_channels
            .zip(analysis.channels)
            .is_some_and(|(maximum, channels)| channels > maximum)
    {
        return Err(CompressionError::InvalidConfig {
            field: "ffmpeg.audio_codec".into(),
            reason: format!("{codec} cannot preserve all {} source channels; choose a compatible codec or explicitly request downmixing with ffmpeg.extra_flags ['-ac', '2'] (use '1' for AMR)", analysis.channels.unwrap()),
        });
    }
    let float = analysis.audio_sample_format.as_deref() == Some("float");
    let bits = analysis.bit_depth.unwrap_or(0);
    let loses_precision = match codec {
        "flac" | "tta" | "alac" => float || bits > 24,
        "wavpack" => bits > 32,
        _ => false,
    };
    if loses_precision
        && !ffmpeg_cfg
            .extra_flags
            .windows(2)
            .any(|pair| pair[0].split(':').next() == Some("-sample_fmt"))
    {
        return Err(CompressionError::InvalidConfig {
            field: "output_format".into(),
            reason: format!("{codec} cannot preserve the source sample precision; choose WAV/AIFF or explicitly set -sample_fmt in ffmpeg.extra_flags"),
        });
    }
    Ok(())
}

fn pcm_codec(analysis: &FileAnalysis, big_endian: bool) -> &'static str {
    // Explicit lossless output must not silently discard source precision.
    // Unknown compressed sources decode to at least 16-bit PCM by default.
    let bits = analysis.bit_depth.unwrap_or(16);
    match (analysis.audio_sample_format.as_deref(), bits, big_endian) {
        (Some("float"), 33.., false) => "pcm_f64le",
        (Some("float"), 33.., true) => "pcm_f64be",
        (Some("float"), _, false) => "pcm_f32le",
        (Some("float"), _, true) => "pcm_f32be",
        (_, 0..=8, false) => "pcm_u8",
        (_, 0..=8, true) => "pcm_s8",
        (_, 9..=16, false) => "pcm_s16le",
        (_, 9..=16, true) => "pcm_s16be",
        (_, 17..=24, false) => "pcm_s24le",
        (_, 17..=24, true) => "pcm_s24be",
        (_, _, false) => "pcm_s32le",
        (_, _, true) => "pcm_s32be",
    }
}

/// Share quality policy between standalone audio and video soundtracks.
pub(crate) fn append_audio_encoding_args(
    args: &mut Vec<String>,
    analysis: &FileAnalysis,
    config: &CompressionConfig,
    ffmpeg_cfg: &crate::config::FfmpegConfig,
    codec: &str,
) {
    let mut filters = Vec::new();
    if codec != "copy" && matches!(analysis.format, FileFormat::Ogg | FileFormat::Ogv) {
        // Vorbis granule timestamps can briefly move backwards at block-size
        // changes. This retains genuine gaps without ignoring decode errors.
        filters.push("aresample=async=1");
    }
    if codec == "libopus" {
        // Opus/Vorbis channel mapping names surround speakers as back channels;
        // common AC3/AAC 5.1(side) needs layout conversion, not a stereo downmix.
        filters.push(match analysis.channels {
            Some(3) => "aformat=channel_layouts=3.0",
            Some(4) => "aformat=channel_layouts=quad",
            Some(5) => "aformat=channel_layouts=5.0",
            Some(6) => "aformat=channel_layouts=5.1",
            Some(7) => "aformat=channel_layouts=6.1",
            Some(8) => "aformat=channel_layouts=7.1",
            Some(1 | 2) => "anull",
            _ => "aformat=channel_layouts=7.1|6.1|5.1|5.0|quad|3.0|stereo|mono",
        });
    }
    if !filters.is_empty() {
        args.extend(["-af".into(), filters.join(",")]);
    }
    if codec == "libopencore_amrnb" {
        args.extend(["-ar".into(), "8000".into(), "-ac".into(), "1".into()]);
    }
    if codec == "flac" {
        // Higher effort only affects time/size; all settings preserve samples.
        let effort = if config.quality >= 90 { "8" } else { "5" };
        args.extend(["-compression_level".into(), effort.into()]);
        return;
    }
    if matches!(codec, "copy" | "wavpack" | "tta" | "alac") || codec.starts_with("pcm_") {
        return;
    }
    if let Some(bitrate) = &ffmpeg_cfg.audio_bitrate {
        args.extend(["-b:a".into(), bitrate.clone()]);
    } else if matches!(codec, "libvorbis" | "libmp3lame") {
        let quality = if codec == "libvorbis" {
            (i32::from(config.quality.min(100)) / 10 - 2).clamp(-1, 8)
        } else {
            // LAME VBR adapts bitrate to content; 0 is its highest quality.
            ((100 - i32::from(config.quality.min(100))) * 9 + 50) / 100
        };
        args.extend(["-q:a".into(), quality.to_string()]);
    } else {
        let bitrate = if codec == "libopencore_amrnb" {
            "12.2k".to_string()
        } else {
            format!("{}k", audio_bitrate_kbps(config.quality, codec, analysis))
        };
        args.extend(["-b:a".into(), bitrate]);
    }
    if codec == "libopus" {
        args.extend(["-vbr".into(), "on".into()]);
    }
}

fn audio_bitrate_kbps(quality: u8, codec: &str, analysis: &FileAnalysis) -> u32 {
    // Stereo reference rates, then budget for the known channel count. Falling
    // back to stereo avoids treating unprobed music as narrow-band speech.
    let stereo = match (codec, quality) {
        ("libopus", 0..=20) => 32,
        ("libopus", 21..=40) => 48,
        ("libopus", 41..=60) => 64,
        ("libopus", 61..=80) => 96,
        ("libopus", 81..=95) => 128,
        ("libopus", _) => 192,
        (_, 0..=20) => 48,
        (_, 21..=40) => 64,
        (_, 41..=60) => 96,
        (_, 61..=80) => 160,
        (_, 81..=95) => 192,
        _ => 256,
    };
    let channels = u32::from(analysis.channels.unwrap_or(2).max(1));
    let mut bitrate = stereo * channels / 2;
    if let Some(rate) = analysis.sample_rate.filter(|rate| *rate < 24_000) {
        bitrate = (u64::from(bitrate) * u64::from(rate) / 44_100).max(16) as u32;
    }
    if analysis.format == FileFormat::Amr && codec == "libopus" {
        bitrate = match quality {
            0..=40 => 8,
            41..=80 => 16,
            _ => 24,
        };
    }
    match codec {
        "ac3" | "ac3_fixed" => [
            32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 448, 512, 576, 640,
        ]
        .into_iter()
        .find(|candidate| *candidate >= bitrate)
        .unwrap_or(640),
        "wmav1" | "wmav2" => bitrate.clamp(48, 320),
        "mp2" => [
            32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384,
        ]
        .into_iter()
        .find(|candidate| *candidate >= bitrate)
        .unwrap_or(384),
        "libopus" => bitrate.clamp(6, 510),
        _ => bitrate.max(16),
    }
}

/// Output-side seeking uses a duration relative to the requested start.
pub(crate) fn append_trim_args(args: &mut Vec<String>, config: &CompressionConfig) {
    if let Some(trim) = &config.trim {
        if let Some(start) = trim.start_ms {
            args.extend(["-ss".into(), milliseconds_to_seconds(start)]);
        }
        if let Some(duration) = trim.duration_ms.or_else(|| {
            trim.end_ms
                .map(|end| end.saturating_sub(trim.start_ms.unwrap_or(0)))
        }) {
            args.extend(["-t".into(), milliseconds_to_seconds(duration)]);
        }
    }
}

fn milliseconds_to_seconds(milliseconds: u64) -> String {
    format!("{}.{:03}", milliseconds / 1000, milliseconds % 1000)
}
