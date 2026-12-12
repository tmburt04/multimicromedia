use crate::detection::FileAnalysis;
use crate::error::{CompressionError, Result};
use image::{metadata::Orientation, ImageDecoder, ImageFormat, ImageReader};
use std::io::Cursor;

pub fn analyze_png(data: &[u8], analysis: &mut FileAnalysis) -> Result<()> {
    let mut decoder = png::Decoder::new(Cursor::new(data));
    // Neither profiles nor text affect geometry, transparency or animation.
    decoder.set_ignore_iccp_chunk(true);
    decoder.set_ignore_text_chunk(true);
    let reader = decoder
        .read_info()
        .map_err(|e| CompressionError::DecodeFailed {
            format: "PNG".to_string(),
            detail: e.to_string(),
        })?;

    let info = reader.info();
    analysis.width = Some(info.width);
    analysis.height = Some(info.height);
    analysis.bit_depth = Some(info.bit_depth as u8);
    analysis.has_alpha = Some(
        matches!(
            info.color_type,
            png::ColorType::Rgba | png::ColorType::GrayscaleAlpha
        ) || info.trns.is_some(),
    );
    analysis.color_type = Some(format!("{:?}", info.color_type));
    analysis.is_animated = Some(info.animation_control.is_some());
    record_orientation(analysis, crate::compression::image::png_orientation(data)?);

    if let Some(anim) = info.animation_control {
        analysis.frame_count = Some(anim.num_frames);
    }

    Ok(())
}

/// Inspect decoder headers without allocating the decoded pixel buffer. Using the
/// same decoder as compression keeps crop validation consistent with its output.
pub(super) fn analyze_raster(
    data: &[u8],
    analysis: &mut FileAnalysis,
    format: ImageFormat,
) -> Result<()> {
    let mut reader = ImageReader::with_format(Cursor::new(data), format);
    reader.limits(crate::compression::image::decode_limits());
    let mut decoder = reader
        .into_decoder()
        .map_err(|error| CompressionError::DecodeFailed {
            format: analysis.format.extension().into(),
            detail: error.to_string(),
        })?;
    record_decoder_info(&decoder, analysis);
    let orientation = decoder
        .orientation()
        .map_err(|error| CompressionError::DecodeFailed {
            format: analysis.format.extension().into(),
            detail: error.to_string(),
        })?;
    record_orientation(analysis, orientation);
    analysis.is_animated = Some(false);
    Ok(())
}

fn record_orientation(analysis: &mut FileAnalysis, orientation: Orientation) {
    // EXIF values 5 through 8 interchange the display axes.
    if orientation.to_exif() >= 5 {
        std::mem::swap(&mut analysis.width, &mut analysis.height);
    }
}

fn record_decoder_info(decoder: &dyn ImageDecoder, analysis: &mut FileAnalysis) {
    let (width, height) = decoder.dimensions();
    let color = decoder.original_color_type();
    analysis.width = Some(width);
    analysis.height = Some(height);
    analysis.has_alpha = Some(decoder.color_type().has_alpha());
    analysis.bit_depth = Some((color.bits_per_pixel() / u16::from(color.channel_count())) as u8);
    analysis.color_type = Some(format!("{color:?}"));
}

pub fn analyze_jpeg(data: &[u8], analysis: &mut FileAnalysis) -> Result<()> {
    let jpeg = crate::compression::image::jpeg_decoder(data)?;
    analysis.width = Some(jpeg.width);
    analysis.height = Some(jpeg.height);
    analysis.bit_depth = Some(8);
    analysis.has_alpha = Some(jpeg.color.has_alpha());
    analysis.color_type = Some(format!("{:?}", jpeg.color));
    analysis.is_animated = Some(false);
    record_orientation(analysis, jpeg.orientation);
    Ok(())
}

/// The WebP decoder allocates metadata from the declared chunk sizes before
/// attempting to read the bytes. Check their bounds first and borrow the EXIF.
pub(crate) fn validate_webp_chunks(data: &[u8]) -> Result<Option<&[u8]>> {
    fn inspect(mut chunks: &[u8], in_frame: bool) -> Result<Option<&[u8]>> {
        let invalid = || CompressionError::DecodeFailed {
            format: "WebP".into(),
            detail: "truncated RIFF chunk".into(),
        };
        let mut exif = None;
        while let Some((header, bytes)) = chunks.split_at_checked(8) {
            let length = u32::from_le_bytes(header[4..].try_into().unwrap()) as usize;
            let (body, rest) = bytes.split_at_checked(length).ok_or_else(invalid)?;
            match &header[..4] {
                b"EXIF" if exif.is_none() => exif = Some(body),
                // The decoder also indexes the first frame's nested chunks.
                b"ANMF" if !in_frame => {
                    inspect(body.get(16..).ok_or_else(invalid)?, true)?;
                }
                _ => {}
            }
            // Odd-sized payloads are padded to a 2-byte boundary.
            chunks = rest.get(length & 1..).unwrap_or_default();
        }
        Ok(exif)
    }
    if data.get(12..16) != Some(b"VP8X") {
        return Ok(None);
    }
    inspect(&data[12..], false)
}

pub fn analyze_webp(data: &[u8], analysis: &mut FileAnalysis) -> Result<()> {
    let exif = validate_webp_chunks(data)?;
    let decoder = image::codecs::webp::WebPDecoder::new(Cursor::new(data)).map_err(|error| {
        CompressionError::DecodeFailed {
            format: "WebP".into(),
            detail: error.to_string(),
        }
    })?;
    record_decoder_info(&decoder, analysis);
    if let Some(orientation) = exif.and_then(Orientation::from_exif_chunk) {
        record_orientation(analysis, orientation);
    }
    analysis.is_animated = Some(decoder.has_animation());
    Ok(())
}

pub fn analyze_gif(data: &[u8], analysis: &mut FileAnalysis) -> Result<()> {
    let mut options = gif::DecodeOptions::new();
    options.skip_frame_decoding(true);
    let mut decoder =
        options
            .read_info(Cursor::new(data))
            .map_err(|e| CompressionError::DecodeFailed {
                format: "GIF".into(),
                detail: e.to_string(),
            })?;
    analysis.width = Some(decoder.width() as u32);
    analysis.height = Some(decoder.height() as u32);
    analysis.bit_depth = Some(8);
    let mut frames = 0u32;
    let mut duration = 0u64;
    let mut transparent = false;
    // read_next_frame would still buffer each frame's compressed LZW data.
    while let Some(frame) =
        decoder
            .next_frame_info()
            .map_err(|e| CompressionError::DecodeFailed {
                format: "GIF".into(),
                detail: e.to_string(),
            })?
    {
        frames = frames.saturating_add(1);
        duration += u64::from(frame.delay) * 10;
        transparent |= frame.transparent.is_some();
    }
    if frames == 0 {
        return Err(CompressionError::DecodeFailed {
            format: "GIF".into(),
            detail: "no image frames".into(),
        });
    }
    analysis.frame_count = Some(frames);
    analysis.is_animated = Some(frames > 1);
    analysis.has_alpha = Some(transparent);
    analysis.duration_ms = Some(duration);
    Ok(())
}

pub fn analyze_bmp(data: &[u8], analysis: &mut FileAnalysis) -> Result<()> {
    analyze_raster(data, analysis, ImageFormat::Bmp)
}

pub fn analyze_heif_family(data: &[u8], analysis: &mut FileAnalysis) -> Result<()> {
    // Box properties are inspected without resolving primary-item associations.

    if data.len() < 12 {
        return Err(CompressionError::DecodeFailed {
            format: "HEIF".to_string(),
            detail: "file too small".to_string(),
        });
    }

    let info = if analysis.format == crate::detection::FileFormat::Heic {
        crate::compression::image::analyze_heic(data)
    } else {
        crate::compression::image::analyze_avif(data)
    };
    if !info.is_valid {
        return Err(CompressionError::DecodeFailed {
            format: analysis.format.extension().into(),
            detail: "invalid HEIF container structure".into(),
        });
    }
    if info.width > 0 && info.height > 0 {
        analysis.width = Some(info.width);
        analysis.height = Some(info.height);
    }

    analysis.bit_depth = (info.bit_depth > 0).then_some(info.bit_depth);
    if info.has_alpha {
        analysis.has_alpha = Some(true);
    }
    analysis.is_animated = Some(info.is_sequence);
    analysis.has_image_grid = info.has_grid;

    Ok(())
}

pub fn analyze_tiff(data: &[u8], analysis: &mut FileAnalysis) -> Result<()> {
    analyze_raster(data, analysis, ImageFormat::Tiff)?;
    analysis.frame_count = Some(count_tiff_images(data)?);
    Ok(())
}

/// Walk the primary IFD chain without decoding any pages. Offsets are untrusted;
/// bound the traversal and reject cycles instead of silently selecting page one.
fn count_tiff_images(data: &[u8]) -> Result<u32> {
    let invalid = || CompressionError::DecodeFailed {
        format: "TIFF".into(),
        detail: "invalid or excessive TIFF page directory chain".into(),
    };
    let little = data.starts_with(b"II");
    let read = |offset: u64, size: usize| -> Option<u64> {
        let start = usize::try_from(offset).ok()?;
        let bytes = data.get(start..start.checked_add(size)?)?;
        Some(if little {
            bytes
                .iter()
                .enumerate()
                .fold(0, |value, (i, &byte)| value | (u64::from(byte) << (i * 8)))
        } else {
            bytes
                .iter()
                .fold(0, |value, &byte| (value << 8) | u64::from(byte))
        })
    };
    let big = read(2, 2) == Some(43);
    let (first_offset, count_size, entry_size, pointer_size) =
        if big { (8, 8, 20, 8) } else { (4, 2, 12, 4) };
    let mut offset = read(first_offset, pointer_size).ok_or_else(invalid)?;
    let mut visited = std::collections::HashSet::new();
    while offset != 0 {
        if visited.len() >= crate::detection::MAX_HEADER_ENTRIES || !visited.insert(offset) {
            return Err(invalid());
        }
        let entries = read(offset, count_size).ok_or_else(invalid)?;
        let next = entries
            .checked_mul(entry_size)
            .and_then(|size| size.checked_add(count_size as u64))
            .and_then(|size| offset.checked_add(size))
            .ok_or_else(invalid)?;
        offset = read(next, pointer_size).ok_or_else(invalid)?;
    }
    u32::try_from(visited.len()).map_err(|_| invalid())
}

pub fn analyze_ico(data: &[u8], analysis: &mut FileAnalysis) -> Result<()> {
    analyze_raster(data, analysis, ImageFormat::Ico)?;
    // The decoder validates the directory and selects the same entry compression uses.
    analysis.frame_count = Some(u32::from(u16::from_le_bytes([data[4], data[5]])));
    Ok(())
}
