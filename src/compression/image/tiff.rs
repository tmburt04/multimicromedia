use super::{matching_icc, memory_budget, reserved, LimitedOutput, RasterMetadata};
use crate::error::{CompressionError, Result};
use ::tiff::decoder::{ChunkType, Decoder, DecodingBuffer, DecodingSampleType, Limits};
use ::tiff::encoder::{colortype, Compression, DeflateLevel, Predictor, TiffEncoder, TiffValue};
use ::tiff::tags::{ExtraSamples, Tag};
use ::tiff::{TiffError, TiffResult};
use image::{ColorType, DynamicImage, ImageBuffer, ImageDecoder};
use std::io::Cursor;

fn decode_error(error: TiffError) -> CompressionError {
    match error {
        TiffError::LimitsExceeded => CompressionError::MemoryLimitExceeded,
        _ => CompressionError::DecodeFailed {
            format: "TIFF".into(),
            detail: error.to_string(),
        },
    }
}

/// Decode directly into the final typed raster. The general image adapter needs
/// a second full raster to expand packed bits, convert CMYK or interleave planes.
pub(super) fn decode_packed(
    data: &[u8],
    header: &dyn ImageDecoder,
) -> Result<Option<DynamicImage>> {
    if header.original_color_type() != header.color_type().into() {
        return Ok(None);
    }
    let size =
        usize::try_from(header.total_bytes()).map_err(|_| CompressionError::MemoryLimitExceeded)?;
    let mut limits = Limits::default();
    limits.decoding_buffer_size = size;
    limits.intermediate_buffer_size = ((memory_budget() / 4) as usize)
        .checked_sub(size)
        .ok_or(CompressionError::MemoryLimitExceeded)?;
    limits.ifd_value_size = limits.ifd_value_size.min(limits.intermediate_buffer_size);
    let mut decoder = Decoder::new(Cursor::new(data))
        .map_err(decode_error)?
        .with_limits(limits);
    let layout = decoder.image_buffer_layout().map_err(decode_error)?;
    if layout.planes != 1 || layout.complete_len != size {
        return Ok(None);
    }
    let (width, height) = header.dimensions();
    macro_rules! read {
        ($sample:ty, $kind:ident, $image:ident) => {{
            let count = size / size_of::<$sample>();
            let mut pixels = reserved::<$sample>(count)?;
            pixels.resize(count, <$sample>::default());
            decoder
                .read_image_bytes(DecodingBuffer::$kind(&mut pixels).as_bytes_mut())
                .map_err(decode_error)?;
            ImageBuffer::from_raw(width, height, pixels).map(DynamicImage::$image)
        }};
    }
    use DecodingSampleType::{F32, U16, U8};
    Ok(match (header.color_type(), layout.sample_type) {
        (ColorType::L8, Some(U8)) => read!(u8, U8, ImageLuma8),
        (ColorType::La8, Some(U8)) => read!(u8, U8, ImageLumaA8),
        (ColorType::Rgb8, Some(U8)) => read!(u8, U8, ImageRgb8),
        (ColorType::Rgba8, Some(U8)) => read!(u8, U8, ImageRgba8),
        (ColorType::L16, Some(U16)) => read!(u16, U16, ImageLuma16),
        (ColorType::La16, Some(U16)) => read!(u16, U16, ImageLumaA16),
        (ColorType::Rgb16, Some(U16)) => read!(u16, U16, ImageRgb16),
        (ColorType::Rgba16, Some(U16)) => read!(u16, U16, ImageRgba16),
        (ColorType::Rgb32F, Some(F32)) => read!(f32, F32, ImageRgb32F),
        (ColorType::Rgba32F, Some(F32)) => read!(f32, F32, ImageRgba32F),
        _ => None,
    })
}

/// Decode full-width strips when the PNG encoder only needs one pass.
pub(super) struct PngStrips<'a> {
    decoder: Decoder<Cursor<&'a [u8]>>,
    info: ::png::Info<'static>,
    size: usize,
    strip_size: usize,
}

impl<'a> PngStrips<'a> {
    pub(super) fn open(data: &'a [u8]) -> Result<Option<Self>> {
        let mut decoder = Decoder::new(Cursor::new(data)).map_err(decode_error)?;
        if !matches!(decoder.get_chunk_type(), ChunkType::Strip)
            || decoder
                .find_tag_unsigned::<u16>(Tag::Orientation)
                .map_err(decode_error)?
                .unwrap_or(1)
                != 1
        {
            return Ok(None);
        }
        let (color, bits) = match decoder.colortype().map_err(decode_error)? {
            ::tiff::ColorType::Gray(bits) => (::png::ColorType::Grayscale, bits),
            ::tiff::ColorType::GrayA(bits) => (::png::ColorType::GrayscaleAlpha, bits),
            ::tiff::ColorType::RGB(bits) => (::png::ColorType::Rgb, bits),
            ::tiff::ColorType::RGBA(bits) => (::png::ColorType::Rgba, bits),
            _ => return Ok(None),
        };
        let (width, height) = decoder.dimensions().map_err(decode_error)?;
        let layout = decoder.image_buffer_layout().map_err(decode_error)?;
        let size = layout.complete_len;
        let depth = match (bits, layout.sample_type) {
            (8, Some(DecodingSampleType::U8)) => ::png::BitDepth::Eight,
            (16, Some(DecodingSampleType::U16)) => ::png::BitDepth::Sixteen,
            _ => return Ok(None),
        };
        if layout.planes != 1
            || size as u64
                != (u64::from(width) * u64::from(height))
                    .saturating_mul(u64::from(bits / 8) * color.samples() as u64)
        {
            return Ok(None);
        }
        let strip_size = decoder
            .image_chunk_buffer_layout(0)
            .map_err(decode_error)?
            .len;
        if strip_size == 0 || strip_size > 16 * 1024 * 1024 || size < 1024 * 1024 {
            return Ok(None);
        }
        if size as u64 > memory_budget() / 4 {
            return Err(CompressionError::MemoryLimitExceeded);
        }
        let mut info = ::png::Info::with_size(width, height);
        info.color_type = color;
        info.bit_depth = depth;
        let icc = decoder.get_tag_u8_vec(Tag::IccProfile).ok();
        info.icc_profile = matching_icc(icc, color.samples() <= 2).map(Into::into);
        if bits == 8 && color.samples() > 1 {
            let sample = super::png::probe_bytes(size, strip_size);
            let mut first = reserved(sample)?;
            first.resize(sample, 0);
            for (index, strip) in first.chunks_mut(strip_size).enumerate() {
                decoder
                    .read_chunk_bytes(index as u32, strip)
                    .map_err(decode_error)?;
            }
            if super::png::may_reduce(&first, &info)? {
                return Ok(None);
            }
        }
        Ok(Some(Self {
            decoder,
            info,
            size,
            strip_size,
        }))
    }

    pub(super) fn encode(self, level: u8, limit: usize) -> Result<Option<Vec<u8>>> {
        let Self {
            mut decoder,
            info,
            size,
            strip_size,
        } = self;
        let count = decoder.strip_count().map_err(decode_error)?;
        if count as usize != size.div_ceil(strip_size) {
            return Err(CompressionError::DecodeFailed {
                format: "TIFF".into(),
                detail: "inconsistent strip count".into(),
            });
        }
        let swap = cfg!(target_endian = "little") && info.bit_depth == ::png::BitDepth::Sixteen;
        let mut pixels = reserved(strip_size)?;
        pixels.resize(strip_size, 0);
        let mut next = 0;
        let output = super::png::encode_strips(info, level, limit, |writer| {
            let mut progress = crate::progress::Counter::bytes(
                "encode-lossless",
                "Encoding lossless PNG",
                "Decoding and compressing TIFF strips.",
                size,
            );
            for index in 0..count {
                let bytes = (size - index as usize * strip_size).min(strip_size);
                let strip = &mut pixels[..bytes];
                decoder
                    .read_chunk_bytes(index, strip)
                    .map_err(decode_error)?;
                next = index + 1;
                if swap {
                    for pair in strip.chunks_exact_mut(2) {
                        pair.swap(0, 1);
                    }
                }
                writer
                    .write_all(strip)
                    .map_err(super::png::png_write_error)?;
                progress.advance(bytes);
            }
            Ok(())
        })?;
        // Hitting the size ceiling is a valid fallback only for readable input.
        for index in next..count {
            decoder
                .read_chunk_bytes(index, &mut pixels)
                .map_err(decode_error)?;
        }
        Ok(output)
    }
}

pub(super) fn encode(
    img: &DynamicImage,
    quality: u8,
    metadata: RasterMetadata,
    output: &mut LimitedOutput,
) -> Result<()> {
    let icc = matching_icc(metadata.icc, img.color().channel_count() <= 2);
    let level = match quality {
        0..=40 => DeflateLevel::Fast,
        41..=85 => DeflateLevel::Balanced,
        _ => DeflateLevel::Best,
    };
    let mut encoder = TiffEncoder::new(output)
        .map_err(encode_error)?
        .with_compression(Compression::Deflate(level));
    // Horizontal prediction must use the full pixel stride. Gray+A is encoded
    // as one gray channel with an extra sample; floats also need no prediction.
    if !matches!(
        img.color(),
        ColorType::La8 | ColorType::La16 | ColorType::Rgb32F | ColorType::Rgba32F
    ) {
        encoder = encoder.with_predictor(Predictor::Horizontal);
    }
    macro_rules! write {
        ($color:ident, $pixels:ident) => {
            write_strips::<colortype::$color>(&mut encoder, img, $pixels.as_raw(), icc.as_deref())
        };
    }
    match img {
        DynamicImage::ImageLuma8(p) => write!(Gray8, p),
        DynamicImage::ImageLumaA8(p) => write!(Gray8, p),
        DynamicImage::ImageRgb8(p) => write!(RGB8, p),
        DynamicImage::ImageRgba8(p) => write!(RGBA8, p),
        DynamicImage::ImageLuma16(p) => write!(Gray16, p),
        DynamicImage::ImageLumaA16(p) => write!(Gray16, p),
        DynamicImage::ImageRgb16(p) => write!(RGB16, p),
        DynamicImage::ImageRgba16(p) => write!(RGBA16, p),
        DynamicImage::ImageRgb32F(p) => write!(RGB32Float, p),
        DynamicImage::ImageRgba32F(p) => write!(RGBA32Float, p),
        _ => {
            return Err(CompressionError::EncodeFailed {
                format: "TIFF".into(),
                detail: "unsupported sample layout".into(),
            })
        }
    }
    .map_err(encode_error)
}

fn write_strips<C: colortype::ColorType>(
    encoder: &mut TiffEncoder<&mut LimitedOutput>,
    img: &DynamicImage,
    pixels: &[C::Inner],
    icc: Option<&[u8]>,
) -> TiffResult<()>
where
    [C::Inner]: TiffValue,
{
    let mut page = encoder.new_image::<C>(img.width(), img.height())?;
    if img.color().has_alpha() {
        if C::BITS_PER_SAMPLE.len() == 1 {
            page.extra_samples(&[ExtraSamples::UnassociatedAlpha])?;
        } else {
            page.encoder()
                .write_tag(Tag::ExtraSamples, ExtraSamples::UnassociatedAlpha.to_u16())?;
        }
    }
    if let Some(profile) = icc {
        page.encoder().write_tag(Tag::IccProfile, profile)?;
    }
    page.write_data(pixels)
}

fn encode_error(error: TiffError) -> CompressionError {
    match error {
        TiffError::LimitsExceeded => CompressionError::MemoryLimitExceeded,
        _ => CompressionError::EncodeFailed {
            format: "TIFF".into(),
            detail: error.to_string(),
        },
    }
}
