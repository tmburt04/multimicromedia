mod archive;
pub mod audio;
pub mod image;
mod output;
pub mod video;

use crate::config::{CompressionConfig, OutputFormat};
use crate::detection::{FileAnalysis, FileFormat};
use crate::error::{CompressionError, Result};
use crate::result::{CompressionResult, CompressionStats};
use std::borrow::Cow;

/// Auto target, before the size check. Explicit stream copy keeps the container.
pub(crate) fn default_output(analysis: &FileAnalysis) -> Option<OutputFormat> {
    use FileFormat::*;
    match analysis.format {
        format if analysis.retain_image() => OutputFormat::from_file_format(format),
        Bmp | Ico | Pbm | Pgm | Ppm | Pam | Farbfeld | Tga | Qoi => Some(OutputFormat::Png),
        Tiff if analysis.bit_depth.is_some_and(|bits| bits <= 16) => Some(OutputFormat::Png),
        Avif => Some(OutputFormat::Webp),
        Heic => Some(OutputFormat::Jpeg),
        Mp3 | Ogg | M4a | Webm => OutputFormat::from_file_format(analysis.format),
        Opus | Amr => Some(OutputFormat::Opus),
        format if format.is_audio() => Some(OutputFormat::Aac),
        format if format.is_video() => Some(OutputFormat::Mp4),
        format if format.is_file() => Some(OutputFormat::Gzip),
        format => OutputFormat::from_file_format(format),
    }
}

fn media_output(
    analysis: &FileAnalysis,
    requested: Option<OutputFormat>,
    copy: bool,
) -> Result<OutputFormat> {
    requested
        .or_else(|| {
            if copy {
                OutputFormat::from_file_format(analysis.format)
            } else {
                default_output(analysis)
            }
        })
        .ok_or_else(|| CompressionError::InvalidConfig {
            field: "output_format".into(),
            reason: "input container is decode-only; choose a compatible output for stream copy"
                .into(),
        })
}

pub async fn compress(
    data: &[u8],
    analysis: &FileAnalysis,
    config: &CompressionConfig,
) -> Result<CompressionResult> {
    compress_input(Cow::Borrowed(data), analysis, config).await
}

/// WASM owns its input copy. Move that allocation into the result on fallback.
pub(crate) async fn compress_input(
    input: Cow<'_, [u8]>,
    analysis: &FileAnalysis,
    config: &CompressionConfig,
) -> Result<CompressionResult> {
    if input.is_empty() || input.len() as u64 != analysis.size {
        return Err(CompressionError::InvalidInput {
            reason: "input is empty or does not match the analyzed file size".into(),
        });
    }
    let validation = crate::validation::validate_config_for_input(config, analysis);
    if !validation.valid {
        return Err(CompressionError::InvalidConfig {
            field: validation
                .errors
                .first()
                .map(|error| error.field.clone())
                .unwrap_or_else(|| "config".into()),
            reason: validation
                .errors
                .iter()
                .map(|error| format!("{}: {}", error.field, error.message))
                .collect::<Vec<_>>()
                .join("; "),
        });
    }
    #[cfg(target_arch = "wasm32")]
    let start = js_sys::Date::now();
    #[cfg(not(target_arch = "wasm32"))]
    let start = std::time::Instant::now();

    let format = analysis.format;
    let archive = config.output_format.is_some_and(OutputFormat::is_archive) || format.is_file();
    let candidate = if archive {
        archive::encode(&input, format, config)?
    } else if format == FileFormat::Svg {
        image::encode_svg(&input, config).await?
    } else if format.is_image() || config.output_format.is_some_and(|f| f.is_image()) {
        image::encode_candidate(&input, analysis, config).await?
    } else {
        let args = media_args(analysis, config)?;
        audio::encode_media(&input, &args).await?
    };

    crate::progress::stage(
        "compare",
        "Checking the result",
        "Checking the output format and size against the original file.",
    );
    let mut warnings = validation.warnings;
    let (compressed, format_out, unchanged) = match candidate {
        Some(bytes) if bytes.is_empty() => {
            return Err(CompressionError::EncodeFailed {
                format: format.extension().into(),
                detail: "encoder returned empty output".into(),
            })
        }
        Some(bytes) if bytes.len() <= input.len() && bytes != input.as_ref() => {
            let actual = FileFormat::detect(&bytes);
            if actual == FileFormat::Unknown {
                return Err(CompressionError::EncodeFailed {
                    format: format.extension().into(),
                    detail: "encoder returned an unrecognized file".into(),
                });
            }
            (bytes, actual, false)
        }
        _ => (input.into_owned(), format, true),
    };
    if unchanged && !archive && !config.preserve_metadata {
        warnings.push("original retained with all metadata intact".into());
    }
    if unchanged && archive {
        warnings.push(
            if config.output_format == Some(OutputFormat::Zip) {
                "ZIP did not reduce the file size; original retained"
            } else if format == FileFormat::Gzip {
                "already gzip-compressed; original retained"
            } else {
                "gzip did not reduce the file size; original retained"
            }
            .into(),
        );
    } else if unchanged
        && (config.resize.is_some()
            || config.crop.is_some()
            || config.trim.is_some()
            || config
                .output_format
                .is_some_and(|f| f.file_format() != format))
    {
        warnings.push("original retained by the size or preservation policy; the requested conversion or transform was not applied".into());
    } else if !unchanged
        && config
            .output_format
            .is_some_and(|f| f.file_format() != format_out)
    {
        warnings.push(format!(
            "encoder returned {} instead of the requested format",
            format_out.extension()
        ));
    }
    #[cfg(target_arch = "wasm32")]
    let time_ms = (js_sys::Date::now() - start) as u64;
    #[cfg(not(target_arch = "wasm32"))]
    let time_ms = start.elapsed().as_millis() as u64;
    let stats = CompressionStats::new(
        analysis.size,
        compressed.len() as u64,
        time_ms,
        format.extension(),
        format_out.extension(),
    );
    Ok(CompressionResult::new(
        compressed, stats, unchanged, warnings,
    ))
}

pub(crate) fn media_args(
    analysis: &FileAnalysis,
    config: &CompressionConfig,
) -> Result<Vec<String>> {
    let defaults = crate::config::FfmpegConfig::default();
    let ffmpeg = config.ffmpeg.as_ref().unwrap_or(&defaults);
    if analysis.format.is_audio() || config.output_format.is_some_and(|f| f.is_audio()) {
        audio::build_audio_args(analysis, config, ffmpeg)
    } else {
        video::build_video_args(analysis, config, ffmpeg)
    }
}
