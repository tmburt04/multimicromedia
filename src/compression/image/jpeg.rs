use crate::config::{CompressionConfig, OutputFormat};
use crate::error::{CompressionError, Result};
use image::{metadata::Orientation, ColorType, DynamicImage, ImageBuffer};
use zune_jpeg::zune_core::{bytestream::ZCursor, colorspace::ColorSpace, options::DecoderOptions};
use zune_jpeg::JpegDecoder;

pub(crate) struct JpegSource<'a> {
    decoder: JpegDecoder<ZCursor<&'a [u8]>>,
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) color: ColorType,
    pub(crate) orientation: Orientation,
}

fn decode_error(detail: impl ToString) -> CompressionError {
    CompressionError::DecodeFailed {
        format: "JPEG".into(),
        detail: detail.to_string(),
    }
}

/// Share the header interpretation between analysis and decoding. The image
/// adapter copies the entire compressed input and reparses headers for each tag.
pub(crate) fn jpeg_decoder(data: &[u8]) -> Result<JpegSource<'_>> {
    let options = DecoderOptions::default()
        .set_strict_mode(false)
        .set_max_width(u16::MAX as usize)
        .set_max_height(u16::MAX as usize);
    let mut decoder = JpegDecoder::new_with_options(ZCursor::new(data), options);
    decoder.decode_headers().map_err(decode_error)?;
    let (width, height) = decoder
        .dimensions()
        .ok_or_else(|| decode_error("missing dimensions"))?;
    let (space, color) = match decoder.input_colorspace() {
        Some(ColorSpace::Luma) => (ColorSpace::Luma, ColorType::L8),
        Some(ColorSpace::LumaA) => (ColorSpace::LumaA, ColorType::La8),
        Some(ColorSpace::RGBA) => (ColorSpace::RGBA, ColorType::Rgba8),
        _ => (ColorSpace::RGB, ColorType::Rgb8),
    };
    decoder.set_options(decoder.options().jpeg_set_out_colorspace(space));
    let orientation = decoder
        .exif()
        .and_then(|bytes| Orientation::from_exif_chunk(bytes))
        .unwrap_or(Orientation::NoTransforms);
    Ok(JpegSource {
        decoder,
        width: width as u32,
        height: height as u32,
        color,
        orientation,
    })
}

pub(super) fn decode_jpeg(
    data: &[u8],
    preserve_metadata: bool,
) -> Result<(DynamicImage, super::RasterMetadata)> {
    let JpegSource {
        mut decoder,
        width,
        height,
        color,
        orientation,
    } = jpeg_decoder(data)?;
    let size = decoder
        .output_buffer_size()
        .ok_or(CompressionError::MemoryLimitExceeded)?;
    super::decode_limits()
        .reserve(size as u64)
        .map_err(super::image_decode_error)?;
    let mut pixels = super::reserved(size)?;
    pixels.resize(size, 0);
    decoder.decode_into(&mut pixels).map_err(decode_error)?;
    let mut exif = decoder.exif().filter(|_| preserve_metadata).cloned();
    if let Some(bytes) = &mut exif {
        let _ = Orientation::remove_from_exif_chunk(bytes);
    }
    let icc = super::matching_icc(decoder.icc_profile(), color.channel_count() <= 2);
    drop(decoder);
    let mut img = match color {
        ColorType::L8 => ImageBuffer::from_raw(width, height, pixels).map(DynamicImage::ImageLuma8),
        ColorType::La8 => {
            ImageBuffer::from_raw(width, height, pixels).map(DynamicImage::ImageLumaA8)
        }
        ColorType::Rgb8 => {
            ImageBuffer::from_raw(width, height, pixels).map(DynamicImage::ImageRgb8)
        }
        ColorType::Rgba8 => {
            ImageBuffer::from_raw(width, height, pixels).map(DynamicImage::ImageRgba8)
        }
        _ => None,
    }
    .ok_or_else(|| decode_error("inconsistent pixel layout"))?;
    img.apply_orientation(orientation);
    Ok((
        img,
        super::RasterMetadata {
            icc,
            exif,
            png_color: None,
        },
    ))
}

pub async fn compress_jpeg(
    data: &[u8],
    config: &CompressionConfig,
    output_format: Option<OutputFormat>,
) -> Result<Vec<u8>> {
    super::compress_generic(
        data,
        config,
        Some(output_format.unwrap_or(OutputFormat::Jpeg)),
    )
    .await
}

pub fn extract_jpeg_metadata(data: &[u8]) -> JpegMetadata {
    let mut metadata = JpegMetadata::default();

    if !data.starts_with(&[0xff, 0xd8]) {
        return metadata;
    }
    let mut offset = 2;
    while data.get(offset) == Some(&0xff) {
        while data.get(offset) == Some(&0xff) {
            offset += 1;
        }
        let Some(&marker) = data.get(offset) else {
            break;
        };
        offset += 1;
        // Entropy-coded scan data is not a sequence of metadata segments.
        if matches!(marker, 0x00 | 0xd9 | 0xda) {
            break;
        }
        if marker == 0x01 || (0xd0..=0xd8).contains(&marker) {
            continue;
        }
        let Some(length_bytes) = data.get(offset..offset.saturating_add(2)) else {
            break;
        };
        let length = u16::from_be_bytes([length_bytes[0], length_bytes[1]]) as usize;
        if length < 2 {
            break;
        }
        let Some(end) = offset.checked_add(length).filter(|&end| end <= data.len()) else {
            break;
        };
        let payload = &data[offset + 2..end];
        match marker {
            0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf
                if payload.len() >= 6 && payload.len() >= 6 + 3 * payload[5] as usize =>
            {
                metadata.is_progressive = matches!(marker, 0xc2 | 0xc6 | 0xca | 0xce);
                metadata.bit_depth = payload[0];
                metadata.height = u16::from_be_bytes([payload[1], payload[2]]);
                metadata.width = u16::from_be_bytes([payload[3], payload[4]]);
                metadata.components = payload[5];
            }
            0xe1 if payload.starts_with(b"Exif\0\0") => metadata.has_exif = true,
            0xe0 if payload.starts_with(b"JFIF\0") => metadata.has_jfif = true,
            0xed => metadata.has_iptc = true,
            0xee => metadata.has_adobe = true,
            _ => {}
        }
        offset = end;
    }

    metadata
}

#[derive(Debug, Default)]
pub struct JpegMetadata {
    pub width: u16,
    pub height: u16,
    pub bit_depth: u8,
    pub components: u8,
    pub is_progressive: bool,
    pub has_exif: bool,
    pub has_jfif: bool,
    pub has_iptc: bool,
    pub has_adobe: bool,
}

impl JpegMetadata {
    pub fn is_cmyk(&self) -> bool {
        self.components == 4
    }

    /// Sampling factors are not extracted; this compatibility accessor returns "unknown".
    pub fn chroma_subsampling(&self) -> &'static str {
        "unknown"
    }
}
