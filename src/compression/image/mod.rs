mod avif;
mod gif;
mod jpeg;
mod png;
mod portable;
mod quantize;
mod resize;
mod svg;
mod tiff;
mod webp;

pub use avif::*;
pub use gif::*;
pub use jpeg::*;
pub use png::*;
pub(crate) use resize::ResizePlan;
pub use svg::*;
pub use webp::*;

use crate::compression::output::LimitedOutput;
use crate::config::{CompressionConfig, OutputFormat};
use crate::detection::{FileAnalysis, FileFormat};
use crate::error::{CompressionError, Result};
use image::{metadata::Orientation, DynamicImage, ImageDecoder, ImageEncoder, ImageReader};
use std::io::{Cursor, Write};

/// None means the source should be retained, without allocating a second copy.
pub(crate) async fn encode_candidate(
    data: &[u8],
    analysis: &FileAnalysis,
    config: &CompressionConfig,
) -> Result<Option<Vec<u8>>> {
    if analysis.retain_image() {
        return Ok(None);
    }
    let output = config
        .output_format
        .or_else(|| super::default_output(analysis))
        .ok_or_else(|| CompressionError::UnsupportedFormat {
            detected: analysis.format.extension().into(),
            fallback: None,
        })?;
    match analysis.format {
        FileFormat::Gif if output == OutputFormat::Gif => {
            return gif::encode_gif(data, analysis, config)
        }
        _ if analysis.is_animated == Some(true) => return Ok(None),
        FileFormat::Tiff
            if output == OutputFormat::Png
                && matches!(analysis.bit_depth, Some(8 | 16))
                && config.resize.is_none()
                && config.crop.is_none() =>
        {
            let png = config.get_png_config();
            if !png.quantize {
                if let Some(strips) = tiff::PngStrips::open(data)? {
                    return strips.encode(png.compression_level, data.len());
                }
            }
        }
        FileFormat::Png
            if config.resize.is_none()
                && config.crop.is_none()
                && png::png_orientation(data)? == Orientation::NoTransforms =>
        {
            if output == OutputFormat::Png {
                return png::optimize_png(data, config);
            }
            if output == OutputFormat::Avif && analysis.has_alpha == Some(false) {
                return avif::encode_avif(data, data.len(), config).await;
            }
        }
        _ => {}
    }
    let (img, metadata) = if analysis.format.requires_ffmpeg() {
        let img = avif::decode_frame(data, config, analysis.format.is_video()).await?;
        (img, RasterMetadata::default())
    } else {
        decode_image_with_metadata(data, config.preserve_metadata)?
    };
    transform_and_encode(img, metadata, output, config, data.len()).await
}

async fn transform_and_encode(
    img: DynamicImage,
    metadata: RasterMetadata,
    output: OutputFormat,
    config: &CompressionConfig,
    limit: usize,
) -> Result<Option<Vec<u8>>> {
    let img = apply_transforms(img, config)?;
    if output == OutputFormat::Avif {
        let png = avif::prepare_avif(&img)?;
        drop(img);
        return avif::encode_avif(&png, limit, config).await;
    }
    encode_image_with_metadata(&img, output, config, metadata, limit)
}

pub async fn compress_generic(
    data: &[u8],
    config: &CompressionConfig,
    output_format: Option<OutputFormat>,
) -> Result<Vec<u8>> {
    let (img, metadata) = decode_image_with_metadata(data, config.preserve_metadata)?;
    let output = output_format.unwrap_or(OutputFormat::Png);
    let encoded = transform_and_encode(img, metadata, output, config, data.len()).await?;
    Ok(encoded
        .filter(|v| v.len() <= data.len())
        .unwrap_or_else(|| data.to_vec()))
}

pub async fn compress_heic(
    data: &[u8],
    config: &CompressionConfig,
    output_format: Option<OutputFormat>,
) -> Result<Vec<u8>> {
    avif::transcode_heif(data, config, output_format.unwrap_or(OutputFormat::Jpeg)).await
}

pub fn decode_image(data: &[u8]) -> Result<DynamicImage> {
    decode_image_with_metadata(data, false).map(|(image, _)| image)
}

#[derive(Default)]
pub(super) struct RasterMetadata {
    icc: Option<Vec<u8>>,
    exif: Option<Vec<u8>>,
    png_color: Option<::png::Info<'static>>,
}

fn matching_icc(icc: Option<Vec<u8>>, grayscale: bool) -> Option<Vec<u8>> {
    icc.filter(|profile| profile.get(16..20) == Some(if grayscale { b"GRAY" } else { b"RGB " }))
}

fn reserved<T>(count: usize) -> Result<Vec<T>> {
    let mut values = Vec::new();
    values
        .try_reserve_exact(count)
        .map_err(|_| CompressionError::MemoryLimitExceeded)?;
    Ok(values)
}

fn image_decode_error(error: image::ImageError) -> CompressionError {
    match error {
        image::ImageError::Limits(_) => CompressionError::MemoryLimitExceeded,
        _ => CompressionError::DecodeFailed {
            format: "image".into(),
            detail: error.to_string(),
        },
    }
}

fn decode_image_with_metadata(
    data: &[u8],
    preserve_metadata: bool,
) -> Result<(DynamicImage, RasterMetadata)> {
    crate::progress::stage(
        "decode",
        "Decoding image",
        "Reading the source pixels. This decoder does not report a percentage.",
    );
    // The image crate's prefix sniffer does not inspect the TGA footer or BigTIFF.
    let format = FileFormat::detect(data);
    if format == FileFormat::Jpeg {
        return jpeg::decode_jpeg(data, preserve_metadata);
    }
    let source_exif = match format {
        FileFormat::Png => png::png_exif(data)?,
        FileFormat::Webp => crate::analysis::validate_webp_chunks(data)?,
        _ => None,
    };
    let codec = image::ImageFormat::from_extension(format.extension()).ok_or_else(|| {
        CompressionError::UnsupportedFormat {
            detected: format.extension().into(),
            fallback: None,
        }
    })?;
    let mut reader = ImageReader::with_format(Cursor::new(data), codec);
    reader.limits(decode_limits());
    let mut decoder = reader.into_decoder().map_err(image_decode_error)?;
    // into_decoder sets codec limits but does not reserve the decoded output,
    // unlike ImageReader::decode. Account for both before allocating pixels.
    let mut limits = decode_limits();
    limits
        .reserve(decoder.total_bytes())
        .map_err(image_decode_error)?;
    decoder.set_limits(limits).map_err(image_decode_error)?;
    let orientation = if let Some(orientation) = source_exif.and_then(Orientation::from_exif_chunk)
    {
        orientation
    } else {
        decoder.orientation().map_err(image_decode_error)?
    };
    let mut exif = if !preserve_metadata {
        None
    } else if let Some(data) = source_exif {
        Some(data.to_vec())
    } else {
        decoder.exif_metadata().map_err(image_decode_error)?
    };
    if let Some(exif) = &mut exif {
        // Pixels are normalized below. Leaving this tag intact rotates them twice.
        let _ = Orientation::remove_from_exif_chunk(exif);
    }
    // Color profiles affect appearance, even when descriptive metadata is stripped.
    // The decoders convert CMYK to RGB; a CMYK profile cannot label those pixels.
    let icc = decoder
        .icc_profile()
        .map_err(image_decode_error)?
        .filter(|profile| matches!(profile.get(16..20), Some(b"RGB " | b"GRAY")));
    let png_color = if format == FileFormat::Png {
        let reader = ::png::Decoder::new_with_limits(
            Cursor::new(data),
            ::png::Limits {
                bytes: (memory_budget() / 4) as usize,
            },
        )
        .read_info()
        .map_err(|error| CompressionError::DecodeFailed {
            format: "PNG".into(),
            detail: error.to_string(),
        })?;
        let source = reader.info();
        let mut info = ::png::Info::default();
        info.source_gamma = source.source_gamma;
        info.source_chromaticities = source.source_chromaticities;
        info.srgb = source.srgb;
        Some(info)
    } else {
        None
    };
    let packed = if format == FileFormat::Tiff && decoder.total_bytes() >= 1024 * 1024 {
        tiff::decode_packed(data, &decoder)?
    } else {
        None
    };
    let mut img = match packed {
        Some(img) => img,
        None => DynamicImage::from_decoder(decoder).map_err(image_decode_error)?,
    };
    img.apply_orientation(orientation);
    Ok((
        img,
        RasterMetadata {
            icc,
            exif,
            png_color,
        },
    ))
}

pub(crate) fn decode_limits() -> image::Limits {
    let mut limits = image::Limits::default();
    // Leave room for the source, encoder workspace and transformed pixel buffers.
    limits.max_alloc = Some(memory_budget() / 4);
    limits
}

pub(crate) const MAX_PALETTE_PIXELS: u64 = memory_budget() / 32;

pub(super) const fn memory_budget() -> u64 {
    crate::config::MAX_WASM_MEMORY_MB as u64 * 1024 * 1024
}

pub fn apply_transforms(mut img: DynamicImage, config: &CompressionConfig) -> Result<DynamicImage> {
    if img.width() == 0 || img.height() == 0 {
        return Err(CompressionError::InvalidInput {
            reason: "image dimensions must be greater than zero".into(),
        });
    }
    // Validate here too: Rust callers can invoke handlers without the WASM entry point.
    if let Some(crop) = &config.crop {
        if crop.width == 0
            || crop.height == 0
            || u64::from(crop.x) + u64::from(crop.width) > u64::from(img.width())
            || u64::from(crop.y) + u64::from(crop.height) > u64::from(img.height())
        {
            return Err(CompressionError::InvalidConfig {
                field: "crop".into(),
                reason: "region exceeds image bounds or is empty".into(),
            });
        }
    }
    if let Some(resize) = &config.resize {
        if resize.width == Some(0) || resize.height == Some(0) {
            return Err(CompressionError::InvalidConfig {
                field: "resize".into(),
                reason: "dimensions must be greater than zero".into(),
            });
        }
    }
    if let Some(ref crop) = config.crop {
        if crop.x != 0 || crop.y != 0 || crop.width != img.width() || crop.height != img.height() {
            crate::progress::stage(
                "transform",
                "Cropping image",
                "Extracting the requested image region.",
            );
            img = img.crop_imm(crop.x, crop.y, crop.width, crop.height);
        }
    }

    if let Some(config) = &config.resize {
        let source = (img.width(), img.height());
        let plan = ResizePlan::new(source, config, img.color().bytes_per_pixel())?;
        if plan.scaled != source {
            img = resize::resize(&img, plan)?;
        } else if plan.output != source {
            // A 1:1 center crop must retain even RGB under transparent pixels.
            let (w, h) = plan.output;
            img = img.crop_imm((source.0 - w) / 2, (source.1 - h) / 2, w, h);
        }
    }

    Ok(img)
}

fn has_transparency(img: &DynamicImage) -> bool {
    match img {
        DynamicImage::ImageLumaA8(buffer) => buffer.pixels().any(|pixel| pixel[1] != 255),
        DynamicImage::ImageRgba8(buffer) => buffer.pixels().any(|pixel| pixel[3] != 255),
        DynamicImage::ImageLumaA16(buffer) => buffer.pixels().any(|pixel| pixel[1] != 65535),
        DynamicImage::ImageRgba16(buffer) => buffer.pixels().any(|pixel| pixel[3] != 65535),
        DynamicImage::ImageRgba32F(buffer) => buffer.pixels().any(|pixel| pixel[3] != 1.0),
        _ => false,
    }
}

pub fn encode_image(
    img: &DynamicImage,
    format: OutputFormat,
    config: &CompressionConfig,
) -> Result<Vec<u8>> {
    encode_image_with_metadata(
        img,
        format,
        config,
        RasterMetadata::default(),
        (memory_budget() / 4) as usize,
    )?
    .ok_or(CompressionError::MemoryLimitExceeded)
}

/// Apply limits to the final dimensions, after crop, orientation and resize.
/// A small grayscale source can still require an enormous RGBA conversion.
pub(crate) fn check_output_size(format: OutputFormat, width: u32, height: u32) -> Result<()> {
    let max_side = match format {
        OutputFormat::Ico => 256,
        OutputFormat::Webp => 16_384,
        OutputFormat::Jpeg | OutputFormat::Gif | OutputFormat::Tga => u16::MAX as u32,
        _ => u32::MAX,
    };
    let max_pixels = match format {
        OutputFormat::Gif => MAX_PALETTE_PIXELS,
        OutputFormat::Webp | OutputFormat::Qoi | OutputFormat::Tga => memory_budget() / 16,
        _ => u64::MAX,
    };
    let reason = if width.max(height) > max_side {
        format!(
            "{} allows at most {max_side} pixels per side",
            format.extension()
        )
    } else if u64::from(width) * u64::from(height) > max_pixels {
        format!(
            "{} exceeds the {max_pixels}-pixel conversion budget",
            format.extension()
        )
    } else {
        return Ok(());
    };
    Err(CompressionError::InvalidConfig {
        field: "output_format".into(),
        reason: format!("{reason} at {width} x {height}; resize to fit or choose another format"),
    })
}

fn encode_image_with_metadata(
    img: &DynamicImage,
    format: OutputFormat,
    config: &CompressionConfig,
    mut metadata: RasterMetadata,
    limit: usize,
) -> Result<Option<Vec<u8>>> {
    crate::progress::stage(
        "encode",
        "Encoding image",
        "Writing the selected output format. This encoder does not report a percentage.",
    );
    check_output_size(format, img.width(), img.height())?;
    let mut output = LimitedOutput::new(limit);
    if config.crop.is_some() || config.resize.is_some() {
        // EXIF may include stale dimensions and thumbnails after a transform.
        metadata.exif = None;
    }

    let encoded = match format {
        OutputFormat::Png => return png::encode_dynamic_image(img, config, metadata, limit),
        OutputFormat::Jpeg => {
            let cfg = config.get_jpeg_config();
            encode_jpeg_image(img, &cfg, &mut output, metadata)
        }
        OutputFormat::Webp => encode_webp_image(img, &mut output, metadata),
        OutputFormat::Gif => {
            let converted;
            let rgba = match img.as_rgba8() {
                Some(buffer) => buffer,
                None => {
                    converted = img.to_rgba8();
                    &converted
                }
            };
            return gif::quantize_gif_frame(rgba, config.get_gif_config().max_colors, limit);
        }
        OutputFormat::Bmp => {
            if u64::from(img.width()) * u64::from(img.height()) >= limit as u64 {
                return Ok(None);
            }
            img.write_to(&mut output, image::ImageFormat::Bmp)
                .map_err(|e| CompressionError::EncodeFailed {
                    format: "BMP".to_string(),
                    detail: e.to_string(),
                })
        }
        OutputFormat::Tiff => tiff::encode(img, config.quality, metadata, &mut output),
        OutputFormat::Ico => img
            .write_to(&mut output, image::ImageFormat::Ico)
            .map_err(|e| CompressionError::EncodeFailed {
                format: "ICO".to_string(),
                detail: e.to_string(),
            }),
        OutputFormat::Pgm
        | OutputFormat::Ppm
        | OutputFormat::Pam
        | OutputFormat::Qoi
        | OutputFormat::Tga
        | OutputFormat::Farbfeld => return portable::encode(img, format, limit),
        _ => {
            return Err(CompressionError::UnsupportedFormat {
                detected: format!("{:?}", format),
                fallback: None,
            });
        }
    };
    if output.exceeded {
        return Ok(None);
    }
    encoded?;
    Ok(Some(output.bytes))
}

fn encode_jpeg_image(
    img: &DynamicImage,
    cfg: &crate::config::JpegConfig,
    output: &mut impl Write,
    mut metadata: RasterMetadata,
) -> Result<()> {
    // An APP1 segment has a 16-bit length including the length itself and
    // the six-byte EXIF signature. PNG and WebP can carry larger payloads.
    metadata.exif = metadata
        .exif
        .filter(|exif| exif.len() <= u16::MAX as usize - 8);
    let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(output, cfg.quality);
    apply_encoder_metadata(&mut encoder, metadata, img.color().channel_count() <= 2);
    // encode_image reads pixels directly and also preserves grayscale encoding.
    let encoded = match img {
        DynamicImage::ImageLuma8(buffer) => encoder.encode_image(buffer),
        DynamicImage::ImageLumaA8(_)
        | DynamicImage::ImageLuma16(_)
        | DynamicImage::ImageLumaA16(_) => encoder.encode_image(&JpegGrayView(img)),
        DynamicImage::ImageRgb8(buffer) => encoder.encode_image(buffer),
        DynamicImage::ImageRgba8(_)
        | DynamicImage::ImageRgba16(_)
        | DynamicImage::ImageRgba32F(_) => encoder.encode_image(&JpegRgbView(img)),
        _ => encoder.encode_image(img),
    };
    encoded.map_err(|e| CompressionError::EncodeFailed {
        format: "JPEG".into(),
        detail: e.to_string(),
    })
}

// JPEG has no alpha. Composite onto white while the encoder reads each pixel,
// without allocating an additional RGB image or exposing invisible source RGB.
fn jpeg_pixel(img: &DynamicImage, x: u32, y: u32) -> [u8; 3] {
    use image::GenericImageView;
    let pixel = img.get_pixel(x, y);
    let alpha = u32::from(pixel[3]);
    [0, 1, 2].map(|channel| {
        ((u32::from(pixel[channel]) * alpha + 255 * (255 - alpha) + 127) / 255) as u8
    })
}

struct JpegRgbView<'a>(&'a DynamicImage);
impl image::GenericImageView for JpegRgbView<'_> {
    type Pixel = image::Rgb<u8>;
    fn dimensions(&self) -> (u32, u32) {
        (self.0.width(), self.0.height())
    }
    fn get_pixel(&self, x: u32, y: u32) -> Self::Pixel {
        image::Rgb(jpeg_pixel(self.0, x, y))
    }
}

struct JpegGrayView<'a>(&'a DynamicImage);
impl image::GenericImageView for JpegGrayView<'_> {
    type Pixel = image::Luma<u8>;
    fn dimensions(&self) -> (u32, u32) {
        (self.0.width(), self.0.height())
    }
    fn get_pixel(&self, x: u32, y: u32) -> Self::Pixel {
        image::Luma([jpeg_pixel(self.0, x, y)[0]])
    }
}

fn encode_webp_image(
    img: &DynamicImage,
    output: &mut impl Write,
    metadata: RasterMetadata,
) -> Result<()> {
    // DynamicImage borrows supported 8-bit grayscale/RGB(A) buffers and the
    // encoder's compatibility hook converts 16-bit/float input only when needed.
    // The pure Rust encoder supports lossless WebP.
    let mut encoder = image::codecs::webp::WebPEncoder::new_lossless(output);
    apply_encoder_metadata(&mut encoder, metadata, false);
    img.write_with_encoder(encoder)
        .map_err(|e| CompressionError::EncodeFailed {
            format: "WebP".to_string(),
            detail: e.to_string(),
        })?;

    Ok(())
}

fn apply_encoder_metadata(
    encoder: &mut impl ImageEncoder,
    metadata: RasterMetadata,
    grayscale: bool,
) {
    if let Some(profile) = matching_icc(metadata.icc, grayscale) {
        let _ = encoder.set_icc_profile(profile);
    }
    if let Some(exif) = metadata.exif {
        let _ = encoder.set_exif_metadata(exif);
    }
}
