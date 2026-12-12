use crate::config::{CompressionConfig, OutputFormat, MAX_INPUT_BYTES, MAX_INPUT_SIZE_MB};
use crate::detection::{FileAnalysis, FileFormat};
use crate::result::ValidationResult;

pub(crate) fn valid_zip_name(name: &str) -> bool {
    if name.is_empty()
        || name.len() > 255
        || name.ends_with([' ', '.'])
        || name
            .chars()
            .any(|c| c.is_control() || r#"\/:*?"<>|"#.contains(c))
    {
        return false;
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_uppercase();
    !matches!(
        stem.as_bytes(),
        b"CON"
            | b"PRN"
            | b"AUX"
            | b"NUL"
            | [b'C', b'O', b'M', b'1'..=b'9']
            | [b'L', b'P', b'T', b'1'..=b'9']
    )
}

pub fn validate_config_for_input(
    config: &CompressionConfig,
    analysis: &FileAnalysis,
) -> ValidationResult {
    let mut result = config.validate(Some(analysis.format));

    if analysis.size == 0 {
        result.add_error("input", "input must not be empty");
    }
    if analysis.size > MAX_INPUT_BYTES as u64 {
        result.add_error(
            "input",
            &format!("file exceeds the maximum size of {} MiB", MAX_INPUT_SIZE_MB),
        );
        return result;
    }
    if analysis.format.is_file() || config.output_format.is_some_and(OutputFormat::is_archive) {
        if result.valid && config.output_format.is_none() && analysis.format != FileFormat::Gzip {
            result.add_warning("no media conversion selected; using lossless gzip if smaller");
        }
        return result;
    }
    if analysis.retain_image() {
        let reason = match analysis.format {
            FileFormat::Tiff | FileFormat::Ico => "all pages or icon sizes",
            FileFormat::Png | FileFormat::Webp => "all animation frames",
            _ => "all HEIF tiles, frames and alpha planes",
        };
        if config.resize.is_some()
            || config.crop.is_some()
            || config.output_format.is_some_and(|target| {
                target.file_format() != analysis.format || analysis.format.requires_ffmpeg()
            })
        {
            result.add_error("input", &format!("this operation cannot preserve {reason}; choose Auto without transforms, gzip or ZIP"));
        } else {
            result.add_warning(&format!("original retained to preserve {reason}"));
        }
        return result;
    }
    let frame = analysis.format.is_video() && config.output_format.is_some_and(|f| f.is_image());
    if frame {
        if config
            .trim
            .as_ref()
            .is_some_and(|trim| trim.end_ms.is_some() || trim.duration_ms.is_some())
        {
            result.add_error(
                "trim",
                "frame extraction accepts only start_ms, not a time range",
            );
        }
        result.add_warning("still output extracts one video frame at trim.start_ms (default 0); no audio or other frames are included");
    }
    if config.output_format == Some(OutputFormat::Avif) || frame {
        if config.ffmpeg.is_some() {
            result.add_error(
                "ffmpeg",
                "audio/video encoder overrides cannot be used for still images",
            );
        }
        if config.output_format == Some(OutputFormat::Avif) {
            result.add_warning("AVIF requires an FFmpeg build with libaom-av1 and the AVIF muxer; transparent pixels are unsupported");
            if let Err(crate::error::CompressionError::InvalidConfig { field, reason }) =
                crate::compression::audio::validate_ffmpeg_args(
                    &crate::compression::image::avif_args(config),
                )
            {
                result.add_error(&field, &reason);
            }
        }
    }
    if analysis.format.is_image() && analysis.format != FileFormat::Svg {
        if let (Some(width), Some(height)) = (analysis.width, analysis.height) {
            let (width, height) = config
                .crop
                .as_ref()
                .map_or((width, height), |crop| (crop.width, crop.height));
            let mut final_size = (width, height);
            if width > 0 && height > 0 {
                if let Some(resize) = &config.resize {
                    match crate::compression::image::ResizePlan::new((width, height), resize, 1) {
                        Ok(plan) => final_size = plan.output,
                        Err(_) => result.add_error(
                            "resize",
                            "resize exceeds the image workspace limit even at one byte per pixel",
                        ),
                    }
                }
            }
            if let Some(output) = config
                .output_format
                .or_else(|| crate::compression::default_output(analysis))
            {
                // An untouched animation operates on frame rectangles, not the full canvas.
                let indexed = output == OutputFormat::Gif
                    && analysis.is_animated == Some(true)
                    && config.crop.is_none()
                    && config.resize.is_none();
                if !indexed {
                    if let Err(crate::error::CompressionError::InvalidConfig { field, reason }) =
                        crate::compression::image::check_output_size(
                            output,
                            final_size.0,
                            final_size.1,
                        )
                    {
                        result.add_error(&field, &reason);
                    }
                }
                if output == OutputFormat::Png
                    && config.get_png_config().quantize
                    && u64::from(final_size.0) * u64::from(final_size.1)
                        > crate::compression::image::MAX_PALETTE_PIXELS
                {
                    result.add_warning("image exceeds the palette training budget; only lossless PNG candidates will be tried");
                }
            }
        }
    }
    // Share argument planning and ask the installed bridge about its own capabilities.
    if result.valid && !frame && (analysis.format.is_audio() || analysis.format.is_video()) {
        let plan = crate::compression::media_args(analysis, config);
        if let Err(crate::error::CompressionError::InvalidConfig { field, reason }) =
            plan.and_then(|args| crate::compression::audio::validate_ffmpeg_args(&args))
        {
            result.add_error(&field, &reason);
        }
    }

    if analysis.format == FileFormat::Svg && (config.resize.is_some() || config.crop.is_some()) {
        result.add_error(
            "output_format",
            "SVG rasterization and transforms are not supported",
        );
    }
    if analysis.is_animated == Some(true)
        && config
            .output_format
            .is_some_and(|f| f.file_format() != analysis.format)
    {
        result.add_error(
            "output_format",
            "animated images cannot be converted without losing frames",
        );
    }
    if config.preserve_metadata && analysis.format.is_image() && analysis.format != FileFormat::Svg
    {
        result.add_warning("raster re-encoding may discard metadata; preservation is best effort");
    }
    if analysis.format.is_video() && !frame && !config.output_format.is_some_and(|f| f.is_audio()) {
        result.add_warning("video transcoding preserves video/audio tracks when the output container supports them; subtitles, attachments and data streams are not retained");
        result.add_warning("video audio channel layouts are not probed; codec negotiation can downmix layouts beyond the encoder's supported channels, including Opus layouts above eight channels");
    } else if analysis.format.is_video() && !frame {
        result.add_warning(
            "audio extraction keeps only the first audio track and requires a source with audio",
        );
        if config.resize.is_some() || config.crop.is_some() {
            result.add_error(
                "output_format",
                "remove image transforms when extracting audio",
            );
        }
    }
    if (analysis.format.is_audio() || analysis.format.is_video())
        && matches!(
            config.output_format,
            Some(OutputFormat::Mp3 | OutputFormat::Mp2 | OutputFormat::Wma | OutputFormat::Amr)
        )
    {
        result.add_warning("this audio format has limited channel support; multichannel sources may require an explicitly configured downmix");
    }
    if analysis.has_alpha == Some(true) {
        if config.output_format == Some(OutputFormat::Jpeg) {
            result.add_warning("JPEG composites transparency over white");
        } else if matches!(
            config.output_format,
            Some(OutputFormat::Pgm | OutputFormat::Ppm)
        ) {
            result.add_error(
                "output_format",
                "PGM/PPM cannot preserve alpha; use PAM or PNG",
            );
        }
    }
    if config.output_format == Some(OutputFormat::Pgm) {
        result.add_warning("PGM converts the image to grayscale");
    }
    if analysis.format.is_image()
        && analysis.bit_depth.is_some_and(|bits| bits > 8)
        && matches!(
            config
                .output_format
                .or_else(|| crate::compression::default_output(analysis)),
            Some(
                OutputFormat::Jpeg
                    | OutputFormat::Webp
                    | OutputFormat::Gif
                    | OutputFormat::Pgm
                    | OutputFormat::Ppm
                    | OutputFormat::Qoi
                    | OutputFormat::Tga
                    | OutputFormat::Avif
            )
        )
    {
        result.add_warning("the requested encoder reduces high-depth samples to 8 bits");
    }
    if !config.get_webp_config().lossless
        && config.output_format == Some(crate::config::OutputFormat::Webp)
    {
        result.add_warning("the pure Rust WebP encoder uses lossless encoding");
    }
    if let Some(ref crop) = config.crop {
        if let (Some(w), Some(h)) = (analysis.width, analysis.height) {
            if u64::from(crop.x) + u64::from(crop.width) > u64::from(w) {
                result.add_error(
                    "crop",
                    &format!(
                        "crop region exceeds image width ({} > {})",
                        u64::from(crop.x) + u64::from(crop.width),
                        w
                    ),
                );
            }
            if u64::from(crop.y) + u64::from(crop.height) > u64::from(h) {
                result.add_error(
                    "crop",
                    &format!(
                        "crop region exceeds image height ({} > {})",
                        u64::from(crop.y) + u64::from(crop.height),
                        h
                    ),
                );
            }
        }
    }

    if let Some(ref trim) = config.trim {
        if let Some(duration) = analysis.duration_ms {
            if let Some(start) = trim.start_ms {
                if start >= duration {
                    result.add_error(
                        "trim.start_ms",
                        &format!(
                            "start time ({}) exceeds media duration ({})",
                            start, duration
                        ),
                    );
                }
            }
            if let Some(end) = trim.end_ms {
                if end > duration {
                    result.add_warning(&format!(
                        "trim.end_ms ({}) exceeds duration ({}), will be clamped",
                        end, duration
                    ));
                }
            }
        }
    }

    if analysis.is_animated == Some(true) {
        if let Some(frames) = analysis.frame_count {
            if frames > 1 && analysis.format == FileFormat::Gif {
                result.add_warning(&format!(
                    "animated GIF with {} frames - processing may be slow",
                    frames
                ));
            }
        }
    }

    if analysis.has_embedded_images && analysis.embedded_image_count > 0 {
        let svg_config = config.get_svg_config();
        if svg_config.compress_embedded_images {
            result.add_warning(&format!(
                "SVG contains {} embedded images that will be compressed",
                analysis.embedded_image_count
            ));
        }
    }

    result
}

pub(crate) fn can_convert(from: FileFormat, to: FileFormat) -> bool {
    if matches!(to, FileFormat::Gzip | FileFormat::Zip) {
        return true;
    }
    if from == FileFormat::Svg {
        return to == FileFormat::Svg;
    }
    OutputFormat::from_file_format(to).is_some()
        && ((from.is_image() && to.is_image())
            || (from.is_audio() && to.is_audio())
            || (from.is_video()
                && (to.is_video()
                    || to.is_audio()
                    || matches!(
                        to,
                        FileFormat::Png | FileFormat::Jpeg | FileFormat::Webp | FileFormat::Avif
                    ))))
}

pub fn validate_format_conversion(from: FileFormat, to: FileFormat) -> ValidationResult {
    let mut result = ValidationResult::ok();
    if can_convert(from, to) {
        return result;
    }
    if from.is_file() {
        result.add_error(
            "output_format",
            "this file supports lossless compression; choose 'gz', 'zip' or Auto",
        );
    } else if from == FileFormat::Svg {
        result.add_error("output_format", "SVG rasterization is not supported");
    } else if OutputFormat::from_file_format(to).is_none() {
        result.add_error(
            "output_format",
            "no encoder is available for this output format",
        );
    } else {
        result.add_error(
            "output_format",
            &format!("cannot convert {} to {}", from.extension(), to.extension()),
        );
    }
    result
}
