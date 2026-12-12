use crate::compression::output::LimitedOutput;
use crate::config::CompressionConfig;
use crate::detection::FileAnalysis;
use crate::error::{CompressionError, Result};
use image::codecs::gif::GifDecoder;
use image::{AnimationDecoder, DynamicImage, Frame, ImageDecoder, RgbaImage};
use std::io::Cursor;

pub async fn compress_gif(
    data: &[u8],
    analysis: &FileAnalysis,
    config: &CompressionConfig,
) -> Result<Vec<u8>> {
    if config
        .output_format
        .is_some_and(|format| format != crate::config::OutputFormat::Gif)
    {
        return super::compress_generic(data, config, config.output_format).await;
    }
    Ok(encode_gif(data, analysis, config)?.unwrap_or_else(|| data.to_vec()))
}

pub(super) fn encode_gif(
    data: &[u8],
    analysis: &FileAnalysis,
    config: &CompressionConfig,
) -> Result<Option<Vec<u8>>> {
    if analysis.is_animated == Some(true) {
        compress_animated_gif(data, config)
    } else {
        compress_static_gif(data, config)
    }
}

fn compress_static_gif(data: &[u8], config: &CompressionConfig) -> Result<Option<Vec<u8>>> {
    let original_size = data.len();
    let gif_cfg = config.get_gif_config();

    let img = super::apply_transforms(super::decode_image(data)?, config)?;
    super::check_output_size(crate::config::OutputFormat::Gif, img.width(), img.height())?;
    let mut direct = LimitedOutput::new(original_size.saturating_sub(1));
    let encoded = img.write_to(&mut direct, image::ImageFormat::Gif);
    let best = if encoded.is_ok() && !direct.exceeded && !direct.bytes.is_empty() {
        Some(direct.bytes)
    } else {
        None
    };
    let limit = best
        .as_ref()
        .map_or(original_size, Vec::len)
        .saturating_sub(1);
    match quantize_gif_frame(&img.into_rgba8(), gif_cfg.max_colors, limit) {
        Ok(output) => Ok(output.or(best)),
        Err(_) if best.is_some() => Ok(best),
        Err(error) => Err(error),
    }
}

pub(super) fn quantize_gif_frame(
    rgba: &RgbaImage,
    max_colors: u16,
    limit: usize,
) -> Result<Option<Vec<u8>>> {
    let width = rgba.width() as usize;
    let height = rgba.height() as usize;
    if width > u16::MAX as usize || height > u16::MAX as usize {
        return Err(CompressionError::EncodeFailed {
            format: "GIF".into(),
            detail: "dimensions exceed the GIF limit of 65535 pixels".into(),
        });
    }

    let indexed = super::quantize::quantize_rgba(rgba.as_raw(), max_colors, 5)?;
    let palette = indexed.palette;
    let mut pixels = indexed.indices;
    let transparent = rgba
        .as_raw()
        .chunks_exact(4)
        .any(|pixel| pixel[3] < 128)
        .then(|| {
            palette
                .iter()
                .enumerate()
                .min_by_key(|(_, color)| color[3])
                .unwrap()
                .0
        });
    if let Some(transparent) = transparent {
        for (index, pixel) in pixels.iter_mut().zip(rgba.as_raw().chunks_exact(4)) {
            if pixel[3] < 128 {
                *index = transparent as u8;
            } else if *index as usize == transparent {
                // GIF has only one transparent index; opaque pixels must use another entry.
                *index = palette
                    .iter()
                    .enumerate()
                    .filter(|(i, _)| *i != transparent)
                    .min_by_key(|(_, color)| {
                        (0..3)
                            .map(|c| (i32::from(color[c]) - i32::from(pixel[c])).pow(2))
                            .sum::<i32>()
                    })
                    .map(|(i, _)| i as u8)
                    .unwrap_or(*index);
            }
        }
    }

    let mut output = LimitedOutput::new(limit);
    let encoded = (|| -> std::result::Result<(), gif::EncodingError> {
        let mut encoder = gif::Encoder::new(&mut output, width as u16, height as u16, &[])?;
        let gif_palette = palette.iter().flat_map(|c| [c[0], c[1], c[2]]).collect();
        let frame = gif::Frame {
            width: width as u16,
            height: height as u16,
            palette: Some(gif_palette),
            buffer: std::borrow::Cow::Owned(pixels),
            transparent: transparent.map(|index| index as u8),
            ..Default::default()
        };
        encoder.write_frame(&frame)?;
        encoder.into_inner()?;
        Ok(())
    })();
    if output.exceeded {
        return Ok(None);
    }
    encoded.map_err(|e| CompressionError::EncodeFailed {
        format: "GIF".into(),
        detail: e.to_string(),
    })?;
    Ok(Some(output.bytes))
}

fn compress_animated_gif(data: &[u8], config: &CompressionConfig) -> Result<Option<Vec<u8>>> {
    if config.crop.is_none() && config.resize.is_none() {
        return recompress_indexed_animation(data, config.preserve_metadata);
    }
    let decode_error = |e: image::ImageError| CompressionError::DecodeFailed {
        format: "GIF".into(),
        detail: e.to_string(),
    };
    let encode_error = |e: image::ImageError| CompressionError::EncodeFailed {
        format: "GIF".into(),
        detail: e.to_string(),
    };
    // Read the loop extension separately; the image decoder supplies composited frames.
    let header = gif::DecodeOptions::new()
        .read_info(Cursor::new(data))
        .map_err(|e| CompressionError::DecodeFailed {
            format: "GIF".into(),
            detail: e.to_string(),
        })?;
    let repeat = match header.repeat() {
        gif::Repeat::Infinite => image::codecs::gif::Repeat::Infinite,
        gif::Repeat::Finite(n) => image::codecs::gif::Repeat::Finite(n),
    };
    drop(header);
    let mut decoder = GifDecoder::new(Cursor::new(data)).map_err(decode_error)?;
    decoder
        .set_limits(super::decode_limits())
        .map_err(decode_error)?;
    let mut output = LimitedOutput::new(data.len().saturating_sub(1));
    let encoded = (|| -> Result<()> {
        let mut encoder = image::codecs::gif::GifEncoder::new(&mut output);
        encoder.set_repeat(repeat).map_err(encode_error)?;
        // Stream frames instead of retaining the entire decoded animation in WASM memory.
        for frame in decoder.into_frames() {
            let frame = frame.map_err(decode_error)?;
            let delay = frame.delay();
            let img =
                super::apply_transforms(DynamicImage::ImageRgba8(frame.into_buffer()), config)?;
            encoder
                .encode_frame(Frame::from_parts(img.into_rgba8(), 0, 0, delay))
                .map_err(encode_error)?;
        }
        Ok(())
    })();
    if output.exceeded {
        return Ok(None);
    }
    encoded?;
    Ok(Some(output.bytes))
}

fn recompress_indexed_animation(data: &[u8], preserve_metadata: bool) -> Result<Option<Vec<u8>>> {
    // Retain local palettes, frame rectangles, transparency, disposal and delay.
    // Compositing every frame and quantizing it again is both slower and lossy
    // when successive frames have different 256-color palettes.
    let Some(extensions) = animation_extensions(data, preserve_metadata) else {
        // Plain-text rendering extensions cannot be represented by gif::Frame.
        return Ok(None);
    };
    let mut options = gif::DecodeOptions::new();
    options.set_memory_limit(gif::MemoryLimit::Bytes(
        std::num::NonZeroU64::new(super::memory_budget() / 4).expect("nonzero memory budget"),
    ));
    let mut decoder =
        options
            .read_info(Cursor::new(data))
            .map_err(|error| CompressionError::DecodeFailed {
                format: "GIF".into(),
                detail: error.to_string(),
            })?;
    let extension_size: usize = extensions.iter().map(|bytes| bytes.len()).sum();
    let mut output = LimitedOutput::new(data.len().saturating_sub(extension_size + 1));
    let encoded = (|| -> Result<()> {
        let encode_error = |error: gif::EncodingError| CompressionError::EncodeFailed {
            format: "GIF".into(),
            detail: error.to_string(),
        };
        let mut encoder = gif::Encoder::new(
            &mut output,
            decoder.width(),
            decoder.height(),
            decoder.global_palette().unwrap_or(&[]),
        )
        .map_err(encode_error)?;
        while let Some(frame) =
            decoder
                .read_next_frame()
                .map_err(|error| CompressionError::DecodeFailed {
                    format: "GIF".into(),
                    detail: error.to_string(),
                })?
        {
            encoder.write_frame(frame).map_err(encode_error)?;
        }
        Ok(())
    })();
    if output.exceeded {
        return Ok(None);
    }
    encoded?;
    if output.bytes.len() >= 13 {
        // gif::Encoder uses background index zero and square pixels by default.
        output.bytes[11..13].copy_from_slice(&data[11..13]);
        // Preserve original application extensions (loop count, ICC, XMP, etc.)
        // before image data. Some consumers ignore a loop extension at the end.
        let header_end = gif_header_end(&output.bytes).expect("encoder produced a GIF header");
        output.bytes.splice(
            header_end..header_end,
            extensions.into_iter().flatten().copied(),
        );
    }
    Ok(Some(output.bytes))
}

fn gif_header_end(data: &[u8]) -> Option<usize> {
    let flags = *data.get(10)?;
    let palette_size = if flags & 0x80 != 0 {
        3 * (2usize << (flags & 7))
    } else {
        0
    };
    let end = 13 + palette_size;
    (end <= data.len()).then_some(end)
}

fn animation_extensions(data: &[u8], preserve_metadata: bool) -> Option<Vec<&[u8]>> {
    let mut offset = gif_header_end(data)?;
    let mut extensions = Vec::new();
    loop {
        let start = offset;
        let label = match *data.get(offset)? {
            0x3b => return Some(extensions),
            0x21 => {
                let label = *data.get(offset + 1)?;
                if label == 0x01 {
                    return None;
                }
                offset += 2;
                Some(label)
            }
            0x2c => {
                let flags = *data.get(offset + 9)?;
                offset += 10;
                if flags & 0x80 != 0 {
                    offset += 3 * (2usize << (flags & 7));
                }
                offset += 1; // Minimum LZW code size.
                None
            }
            _ => return None,
        };
        loop {
            let length = usize::from(*data.get(offset)?);
            offset = offset.checked_add(length + 1)?;
            if offset > data.len() {
                return None;
            }
            if length == 0 {
                break;
            }
        }
        let rendering_extension = label == Some(0xff)
            && matches!(
                data.get(start + 3..start + 14),
                Some(b"NETSCAPE2.0" | b"ANIMEXTS1.0" | b"ICCRGBG1012")
            );
        if label.is_some_and(|label| label != 0xf9 && (preserve_metadata || rendering_extension)) {
            extensions.push(&data[start..offset]);
        }
    }
}

pub fn count_gif_frames(data: &[u8]) -> u32 {
    let mut analysis = FileAnalysis::new(crate::detection::FileFormat::Gif, data.len() as u64);
    crate::analysis::analyze_gif(data, &mut analysis).ok();
    analysis.frame_count.unwrap_or(0)
}
