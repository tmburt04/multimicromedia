use crate::compression::output::LimitedOutput;
use crate::config::{CompressionConfig, PngConfig};
use crate::error::{CompressionError, Result};
use png::{BitDepth, ColorType, Compression, Encoder, Filter};
use std::io::{Cursor, Write};

pub async fn compress_png(data: &[u8], config: &CompressionConfig) -> Result<Vec<u8>> {
    let mut analysis =
        crate::detection::FileAnalysis::new(crate::detection::FileFormat::Png, data.len() as u64);
    crate::analysis::analyze_png(data, &mut analysis)?;
    if analysis.is_animated == Some(true) {
        return Ok(data.to_vec());
    }
    if config.crop.is_some()
        || config.resize.is_some()
        || png_orientation(data)? != image::metadata::Orientation::NoTransforms
        || config
            .output_format
            .is_some_and(|format| format != crate::config::OutputFormat::Png)
    {
        return super::compress_generic(data, config, config.output_format).await;
    }
    Ok(optimize_png(data, config)?.unwrap_or_else(|| data.to_vec()))
}

pub(crate) fn png_orientation(data: &[u8]) -> Result<image::metadata::Orientation> {
    Ok(png_exif(data)?
        .and_then(image::metadata::Orientation::from_exif_chunk)
        .unwrap_or(image::metadata::Orientation::NoTransforms))
}

// Read ancillary chunks before or after IDAT. The decoder is responsible for
// validating the pixel stream. Stop at IEND or the first incomplete chunk.
fn chunks(data: &[u8]) -> impl Iterator<Item = &[u8]> {
    let mut remaining = data.get(8..).unwrap_or_default();
    std::iter::from_fn(move || {
        let header = remaining.get(..8)?;
        let length = u32::from_be_bytes(header[..4].try_into().ok()?) as usize;
        let (chunk, tail) = remaining.split_at_checked(length.checked_add(12)?)?;
        remaining = if &header[4..] == b"IEND" { &[] } else { tail };
        Some(chunk)
    })
}

fn valid_crc(chunk: &[u8]) -> bool {
    let end = chunk.len() - 4;
    crc32fast::hash(&chunk[4..end]).to_be_bytes() == chunk[end..]
}

pub(super) fn png_exif(data: &[u8]) -> Result<Option<&[u8]>> {
    let mut exif = None;
    for chunk in chunks(data).filter(|chunk| &chunk[4..8] == b"eXIf") {
        if exif.is_some() || !valid_crc(chunk) {
            return Err(CompressionError::DecodeFailed {
                format: "PNG".into(),
                detail: "invalid or duplicate PNG EXIF chunk".into(),
            });
        }
        exif = Some(&chunk[8..chunk.len() - 4]);
    }
    Ok(exif)
}

/// Keep only the smallest candidate. Every later encoder can stop at that size.
struct Candidates {
    cfg: PngConfig,
    preserve_metadata: bool,
    limit: usize,
    best: Option<Vec<u8>>,
}

impl Candidates {
    fn new(config: &CompressionConfig, limit: usize) -> Self {
        Self {
            cfg: config.get_png_config(),
            preserve_metadata: config.preserve_metadata,
            limit,
            best: None,
        }
    }
}

#[derive(Clone, Copy)]
enum Rows {
    Direct,
    Swap16,
    Reduce(usize),
}

pub(super) fn optimize_png(data: &[u8], config: &CompressionConfig) -> Result<Option<Vec<u8>>> {
    let (mut reader, size) = open_png(data, config.preserve_metadata)?;
    let (color_chunks, trailing) = extra_color_chunks(data);
    let mut candidates = Candidates::new(config, data.len().saturating_sub(color_chunks.len() + 1));
    let info = reader.info();
    // Only bypass the full raster when no later pass could improve the result.
    // Interlaced rows arrive out of order. Trailing metadata is not yet in Info.
    let can_stream = size >= 4 * 1024 * 1024
        && !info.interlaced
        && !candidates.cfg.quantize
        && (!trailing || !config.preserve_metadata)
        && info.color_type != ColorType::Indexed
        && info.trns.is_none()
        && info.sbit.is_none()
        && info.bkgd.is_none();
    let mut prefix = Vec::new();
    if can_stream && info.bit_depth == BitDepth::Eight && info.color_type.samples() > 1 {
        let stride = size / info.height as usize;
        let bytes = probe_bytes(size, stride);
        prefix = super::reserved(bytes)?;
        prefix.resize(bytes, 0);
        for row in prefix.chunks_exact_mut(stride) {
            reader.read_row(row).map_err(png_decode_error)?;
        }
    }
    if can_stream && !may_reduce(&prefix, reader.info())? {
        let mut info = reader.info().clone();
        candidates.filter_metadata(&mut info);
        let mut progress = crate::progress::Counter::bytes(
            "encode-lossless",
            "Encoding lossless PNG",
            "Decoding and compressing PNG rows.",
            size,
        );
        candidates.best = encode_strips(
            info,
            candidates.cfg.compression_level,
            candidates.limit,
            |writer| {
                let mut write = |bytes: &[u8]| -> Result<()> {
                    writer.write_all(bytes).map_err(png_write_error)?;
                    progress.advance(bytes.len());
                    Ok(())
                };
                write(&prefix)?;
                while let Some(row) = reader.next_row().map_err(png_decode_error)? {
                    write(row.data())?;
                }
                Ok(())
            },
        )?;
        // A full output budget can stop the encoder before the decoder has
        // validated the final rows. A corrupt source must still reject the call.
        if candidates.best.is_none() {
            while reader.next_row().map_err(png_decode_error)?.is_some() {}
        }
        reader.finish().map_err(png_decode_error)?;
    } else {
        let (pixels, info) = decode_png(reader, size, prefix)?;
        if candidates.try_pixels(&pixels, &info, Rows::Direct)? {
            drop(pixels);
            candidates.quantize(&super::decode_image(data)?.into_rgba8(), 4, &info)?;
        }
    }
    // The encoder omits HDR color chunks. Insert them before PLTE only once.
    if let Some(best) = &mut candidates.best {
        if !color_chunks.is_empty() {
            best.splice(33..33, color_chunks);
        }
    }
    Ok(candidates.best)
}

/// Read whole rows or strips. A few leading rows of a photograph can be
/// almost uniform, especially near the poles of a panorama.
pub(super) fn probe_bytes(size: usize, stride: usize) -> usize {
    ((2 * 1024 * 1024 / stride).max(1) * stride).min(size)
}

/// A prefix can rule out a lossless palette or channel reduction, never prove
/// one. If either remains possible the regular encoder checks every pixel.
pub(super) fn may_reduce(prefix: &[u8], info: &png::Info<'_>) -> Result<bool> {
    if info.bit_depth != BitDepth::Eight || info.color_type.samples() == 1 {
        return Ok(false);
    }
    Ok(reduced_color(prefix, info).is_some()
        || (info.color_type.samples() >= 3
            && super::quantize::exact_palette(prefix, info.color_type.samples(), 256)?.is_some()))
}

/// Encode transformed pixels directly, avoiding an intermediate PNG encode/decode.
pub(super) fn encode_dynamic_image(
    img: &image::DynamicImage,
    config: &CompressionConfig,
    metadata: super::RasterMetadata,
    limit: usize,
) -> Result<Option<Vec<u8>>> {
    let (info, rows) = image_info(img, metadata)?;
    let mut candidates = Candidates::new(config, limit);
    if candidates.try_pixels(img.as_bytes(), &info, rows)? {
        candidates.quantize(&img.to_rgba8(), 4, &info)?;
    }
    Ok(candidates.best)
}

/// A bridge frame is temporary. Write it once with a fast filter and no
/// palette search, without building a second full-size compressed buffer.
pub(super) fn bridge_frame(img: &image::DynamicImage) -> Result<Vec<u8>> {
    let (info, rows) = image_info(img, super::RasterMetadata::default())?;
    let mut frame = Candidates {
        cfg: PngConfig {
            compression_level: 2,
            ..Default::default()
        },
        preserve_metadata: false,
        limit: (super::memory_budget() / 4) as usize,
        best: None,
    };
    frame.encode(img.as_bytes(), &info, rows)?;
    frame.best.ok_or(CompressionError::MemoryLimitExceeded)
}

fn image_info(
    img: &image::DynamicImage,
    metadata: super::RasterMetadata,
) -> Result<(png::Info<'static>, Rows)> {
    use image::ColorType as ImageColor;

    let (color_type, bit_depth) = match img.color() {
        ImageColor::L8 => (ColorType::Grayscale, BitDepth::Eight),
        ImageColor::La8 => (ColorType::GrayscaleAlpha, BitDepth::Eight),
        ImageColor::Rgb8 => (ColorType::Rgb, BitDepth::Eight),
        ImageColor::Rgba8 => (ColorType::Rgba, BitDepth::Eight),
        ImageColor::L16 => (ColorType::Grayscale, BitDepth::Sixteen),
        ImageColor::La16 => (ColorType::GrayscaleAlpha, BitDepth::Sixteen),
        ImageColor::Rgb16 => (ColorType::Rgb, BitDepth::Sixteen),
        ImageColor::Rgba16 => (ColorType::Rgba, BitDepth::Sixteen),
        color => {
            return Err(CompressionError::EncodeFailed {
                format: "PNG".into(),
                detail: format!("unsupported PNG sample type {color:?}"),
            });
        }
    };
    let mut info = metadata.png_color.unwrap_or_default();
    info.width = img.width();
    info.height = img.height();
    info.color_type = color_type;
    info.bit_depth = bit_depth;
    info.icc_profile = metadata.icc.map(Into::into);
    info.exif_metadata = metadata.exif.map(Into::into);
    let rows = if bit_depth == BitDepth::Sixteen && cfg!(target_endian = "little") {
        Rows::Swap16
    } else {
        Rows::Direct
    };
    Ok((info, rows))
}

impl Candidates {
    /// Returns true only when palette reduction needs an expanded RGBA buffer.
    fn try_pixels(&mut self, pixels: &[u8], info: &png::Info<'_>, rows: Rows) -> Result<bool> {
        self.encode(pixels, info, rows)?;
        crate::progress::stage(
            "analyze-channels",
            "Checking image channels",
            "Looking for redundant color or alpha channels.",
        );
        if let Some(color) = reduced_color(pixels, info) {
            let mut reduced = info.clone();
            reduced.color_type = color;
            reduced.palette = None;
            self.encode(pixels, &reduced, Rows::Reduce(info.color_type.samples()))?;
        }
        if info.icc_profile.is_some()
            && matches!(
                info.color_type,
                ColorType::Grayscale | ColorType::GrayscaleAlpha
            )
        {
            return Ok(false); // A gray ICC profile cannot label an RGB palette.
        }
        let direct = info.bit_depth == BitDepth::Eight
            && info.trns.is_none()
            && info.color_type != ColorType::Indexed;
        let channels = info.color_type.samples();
        if direct && channels >= 3 && info.sbit.is_none() && info.bkgd.is_none() {
            if let Some(indexed) = super::quantize::exact_palette(pixels, channels, 256)? {
                let exact = indexed.palette.len() <= usize::from(self.cfg.max_colors);
                self.encode_indexed(indexed, info)?;
                if exact {
                    return Ok(false);
                }
            }
        }
        if !self.cfg.quantize
            || u64::from(info.width) * u64::from(info.height) > super::MAX_PALETTE_PIXELS
        {
            return Ok(false);
        }
        if direct {
            self.quantize(pixels, channels, info)?;
        }
        Ok(!direct)
    }

    fn quantize(&mut self, pixels: &[u8], channels: usize, info: &png::Info<'_>) -> Result<()> {
        let sampling = match self.cfg.compression_level {
            0..=2 => 10,
            3..=5 => 5,
            _ => 1,
        };
        let indexed =
            super::quantize::quantize_pixels(pixels, channels, self.cfg.max_colors, sampling)?;
        self.encode_indexed(indexed, info)
    }
}

fn extra_color_chunks(data: &[u8]) -> (Vec<u8>, bool) {
    let mut color = [None; 3];
    let mut saw_pixels = false;
    let mut trailing = false;
    for chunk in chunks(data) {
        match (&chunk[4..8], chunk.len() - 12) {
            (b"IDAT", _) => saw_pixels = true,
            (b"cICP", 4) if valid_crc(chunk) => color[0] = Some(chunk),
            (b"mDCV", 24) if valid_crc(chunk) => color[1] = Some(chunk),
            (b"cLLI", 8) if valid_crc(chunk) => color[2] = Some(chunk),
            (b"IEND", _) => break,
            _ => trailing |= saw_pixels,
        }
    }
    (
        color.into_iter().flatten().flatten().copied().collect(),
        trailing,
    )
}

type PngReader<'a> = png::Reader<Cursor<&'a [u8]>>;

fn open_png(data: &[u8], preserve_metadata: bool) -> Result<(PngReader<'_>, usize)> {
    crate::progress::stage(
        "decode",
        "Decoding PNG",
        "Reading source pixels and metadata. The decoder does not report a percentage.",
    );
    let limit = (super::memory_budget() / 4) as usize;
    let mut decoder =
        png::Decoder::new_with_limits(Cursor::new(data), png::Limits { bytes: limit });
    decoder.set_ignore_text_chunk(!preserve_metadata);
    let reader = decoder.read_info().map_err(png_decode_error)?;
    let size = reader
        .output_buffer_size()
        .ok_or(CompressionError::MemoryLimitExceeded)?;
    if size > limit {
        return Err(CompressionError::MemoryLimitExceeded);
    }
    Ok((reader, size))
}

fn decode_png(
    mut reader: PngReader<'_>,
    size: usize,
    mut pixels: Vec<u8>,
) -> Result<(Vec<u8>, png::Info<'static>)> {
    let offset = pixels.len();
    pixels
        .try_reserve_exact(size - offset)
        .map_err(|_| CompressionError::MemoryLimitExceeded)?;
    pixels.resize(size, 0);
    if offset == 0 {
        let frame = reader.next_frame(&mut pixels).map_err(png_decode_error)?;
        pixels.truncate(frame.buffer_size());
    } else {
        let stride = size / reader.info().height as usize;
        for row in pixels[offset..].chunks_exact_mut(stride) {
            reader.read_row(row).map_err(png_decode_error)?;
        }
        reader.next_row().map_err(png_decode_error)?;
    }
    // Read trailing metadata and validate the remainder of the PNG stream.
    reader.finish().map_err(png_decode_error)?;
    let mut info = reader.info().clone();
    // The decoder compacts 8-bit color keys. PNG stores each key sample as
    // two bytes, even for gray and RGB images with fewer than 16 bits.
    if info.bit_depth != BitDepth::Sixteen
        && matches!(info.color_type, ColorType::Grayscale | ColorType::Rgb)
    {
        if let Some(key) = &info.trns {
            info.trns = Some(key.iter().flat_map(|v| [0, *v]).collect::<Vec<_>>().into());
        }
    }
    info.interlaced = false;
    info.animation_control = None;
    info.frame_control = None;
    Ok((pixels, info))
}

pub(super) fn png_write_error(error: std::io::Error) -> CompressionError {
    png_encode_error(png::EncodingError::IoError(error))
}

fn png_decode_error(error: png::DecodingError) -> CompressionError {
    if matches!(error, png::DecodingError::LimitsExceeded) {
        CompressionError::MemoryLimitExceeded
    } else {
        CompressionError::DecodeFailed {
            format: "PNG".into(),
            detail: error.to_string(),
        }
    }
}

fn png_encode_error(error: png::EncodingError) -> CompressionError {
    match error {
        png::EncodingError::LimitsExceeded => CompressionError::MemoryLimitExceeded,
        png::EncodingError::IoError(ref e) if e.kind() == std::io::ErrorKind::OutOfMemory => {
            CompressionError::MemoryLimitExceeded
        }
        _ => CompressionError::EncodeFailed {
            format: "PNG".into(),
            detail: error.to_string(),
        },
    }
}

fn start_encoder<'a>(
    output: &'a mut LimitedOutput,
    info: png::Info<'_>,
    level: u8,
    unfiltered: bool,
) -> std::result::Result<png::Writer<&'a mut LimitedOutput>, png::EncodingError> {
    let mut encoder = Encoder::with_info(output, info)?;
    encoder.set_compression(match level {
        0..=2 => Compression::Fast,
        3..=6 => Compression::Balanced,
        _ => Compression::High,
    });
    if unfiltered {
        encoder.set_filter(Filter::NoFilter);
    } else if level < 4 {
        encoder.set_filter(Filter::Sub);
    }
    encoder.write_header()
}

const IDAT_SIZE: usize = 64 * 1024;

/// A single non-interlaced PNG stream for sources that already supply ordered strips.
pub(super) fn encode_strips(
    info: png::Info<'_>,
    level: u8,
    limit: usize,
    write: impl FnOnce(&mut dyn Write) -> Result<()>,
) -> Result<Option<Vec<u8>>> {
    let mut output = LimitedOutput::new(limit);
    let encoded = (|| {
        let mut writer =
            start_encoder(&mut output, info, level, false).map_err(png_encode_error)?;
        let mut stream = writer
            .stream_writer_with_size(IDAT_SIZE)
            .map_err(png_encode_error)?;
        write(&mut stream)?;
        stream.finish().map_err(png_encode_error)?;
        writer.finish().map_err(png_encode_error)
    })();
    if output.exceeded {
        return Ok(None);
    }
    encoded?;
    Ok(Some(output.bytes))
}

impl Candidates {
    fn filter_metadata(&self, info: &mut png::Info<'_>) {
        if !self.preserve_metadata {
            info.exif_metadata = None;
            info.uncompressed_latin1_text.clear();
            info.compressed_latin1_text.clear();
            info.utf8_text.clear();
            info.pixel_dims = None;
        }
    }

    fn encode(&mut self, pixels: &[u8], info: &png::Info<'_>, rows: Rows) -> Result<()> {
        let indexed = info.color_type == ColorType::Indexed;
        self.encode_filtered(pixels, info, rows, indexed)?;
        if indexed && self.cfg.compression_level >= 4 {
            self.encode_filtered(pixels, info, rows, false)?;
        }
        Ok(())
    }

    fn encode_filtered(
        &mut self,
        pixels: &[u8],
        source: &png::Info<'_>,
        rows: Rows,
        unfiltered_palette: bool,
    ) -> Result<()> {
        let mut info = source.clone();
        self.filter_metadata(&mut info);
        let extra = source.sbit.as_ref().map_or(0, |s| s.len() + 12);
        let mut output = LimitedOutput::new(self.limit.saturating_sub(extra));
        let encode = (|| -> std::result::Result<(), png::EncodingError> {
            let mut writer = start_encoder(
                &mut output,
                info,
                self.cfg.compression_level,
                unfiltered_palette,
            )?;
            if let Some(background) = &source.bkgd {
                writer.write_chunk(png::chunk::bKGD, background)?;
            }
            let indexed = source.color_type == ColorType::Indexed;
            let mut progress = crate::progress::Counter::bytes(
                if indexed {
                    "encode-palette"
                } else {
                    "encode-lossless"
                },
                if indexed {
                    "Encoding palette PNG"
                } else {
                    "Encoding lossless PNG"
                },
                "Filtering and compressing image rows.",
                pixels.len(),
            );
            if matches!(rows, Rows::Direct) && pixels.len() < 1024 * 1024 {
                writer.write_image_data(pixels)?;
                progress.advance(pixels.len());
            } else {
                // Stream IDAT chunks so neither the filtered raster nor the entire
                // compressed payload is duplicated inside the encoder.
                let mut stream = writer.stream_writer_with_size(IDAT_SIZE)?;
                let stride = pixels.len() / source.height as usize;
                let mut scratch = Vec::new();
                if !matches!(rows, Rows::Direct) {
                    scratch
                        .try_reserve_exact(source.raw_row_length() - 1)
                        .map_err(|_| png::EncodingError::LimitsExceeded)?;
                }
                for row in pixels.chunks_exact(stride) {
                    scratch.clear();
                    match rows {
                        Rows::Direct => stream.write_all(row)?,
                        Rows::Swap16 => {
                            for pair in row.chunks_exact(2) {
                                scratch.extend_from_slice(&[pair[1], pair[0]]);
                            }
                            stream.write_all(&scratch)?;
                        }
                        Rows::Reduce(channels) => {
                            for pixel in row.chunks_exact(channels) {
                                match source.color_type {
                                    ColorType::GrayscaleAlpha => {
                                        scratch.extend_from_slice(&[pixel[0], pixel[3]])
                                    }
                                    ColorType::Rgb => scratch.extend_from_slice(&pixel[..3]),
                                    _ => scratch.push(pixel[0]),
                                }
                            }
                            stream.write_all(&scratch)?;
                        }
                    }
                    progress.advance(row.len());
                }
                stream.finish()?;
            }
            writer.finish()
        })();
        if output.exceeded {
            return Ok(());
        }
        encode.map_err(png_encode_error)?;
        if let Some(bits) = &source.sbit {
            // sBIT must precede PLTE, immediately after the fixed IHDR.
            let mut chunk = Vec::with_capacity(extra);
            chunk.extend_from_slice(&(bits.len() as u32).to_be_bytes());
            chunk.extend_from_slice(b"sBIT");
            chunk.extend_from_slice(bits);
            chunk.extend_from_slice(&crc32fast::hash(&chunk[4..]).to_be_bytes());
            output.bytes.splice(33..33, chunk);
        }
        self.limit = output.bytes.len() - 1;
        self.best = Some(output.bytes);
        Ok(())
    }

    fn encode_indexed(
        &mut self,
        indexed: super::quantize::IndexedPixels,
        source_info: &png::Info<'_>,
    ) -> Result<()> {
        let palette = indexed.palette;
        let mut pixels = indexed.indices;

        let mut info = source_info.clone();
        info.color_type = ColorType::Indexed;
        info.bit_depth = match palette.len() {
            0..=2 => BitDepth::One,
            3..=4 => BitDepth::Two,
            5..=16 => BitDepth::Four,
            _ => BitDepth::Eight,
        };
        // Sub-byte PNG samples are MSB-first and every row starts on a byte boundary.
        let bits = info.bit_depth as usize;
        if bits < 8 {
            let width = info.width as usize;
            let mut written = 0;
            // The write head never passes the unread indices, even for odd widths.
            for start in (0..pixels.len()).step_by(width) {
                for x in (0..width).step_by(8 / bits) {
                    let mut byte = 0;
                    for (i, index) in pixels[start + x..start + width.min(x + 8 / bits)]
                        .iter()
                        .enumerate()
                    {
                        byte |= index << (8 - (i + 1) * bits);
                    }
                    pixels[written] = byte;
                    written += 1;
                }
            }
            pixels.truncate(written);
        }
        info.sbit = None;
        info.bkgd = None;
        info.palette = Some(
            palette
                .iter()
                .flat_map(|c| [c[0], c[1], c[2]])
                .collect::<Vec<_>>()
                .into(),
        );
        let mut transparency: Vec<_> = palette.iter().map(|c| c[3]).collect();
        while transparency.last() == Some(&255) {
            transparency.pop();
        }
        info.trns = (!transparency.is_empty()).then(|| transparency.into());
        self.encode(&pixels, &info, Rows::Direct)
    }
}

fn reduced_color(src: &[u8], info: &png::Info<'_>) -> Option<ColorType> {
    // These chunks depend on channel count or individual sample values. Keep
    // their original representation rather than corrupting color semantics.
    if info.bit_depth != BitDepth::Eight
        || info.trns.is_some()
        || info.icc_profile.is_some()
        || info.sbit.is_some()
        || info.bkgd.is_some()
    {
        return None;
    }
    match info.color_type {
        ColorType::GrayscaleAlpha => src
            .chunks_exact(2)
            .all(|p| p[1] == 255)
            .then_some(ColorType::Grayscale),
        ColorType::Rgb => src
            .chunks_exact(3)
            .all(|p| p[0] == p[1] && p[1] == p[2])
            .then_some(ColorType::Grayscale),
        ColorType::Rgba => {
            let (mut gray, mut opaque) = (true, true);
            for p in src.chunks_exact(4) {
                gray &= p[0] == p[1] && p[1] == p[2];
                opaque &= p[3] == 255;
                if !gray && !opaque {
                    return None;
                }
            }
            Some(if !gray {
                ColorType::Rgb
            } else if opaque {
                ColorType::Grayscale
            } else {
                ColorType::GrayscaleAlpha
            })
        }
        _ => None,
    }
}
