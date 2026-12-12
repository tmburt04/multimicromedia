use crate::compression::output::LimitedOutput;
use crate::config::OutputFormat;
use crate::error::{CompressionError, Result};
use image::codecs::pnm::{PnmEncoder, PnmSubtype, SampleEncoding};
use image::DynamicImage;
use std::io::Write;

pub(super) fn encode(
    img: &DynamicImage,
    format: OutputFormat,
    limit: usize,
) -> Result<Option<Vec<u8>>> {
    use OutputFormat::*;
    if matches!(format, Pgm | Ppm) && img.color().has_alpha() {
        return Err(CompressionError::InvalidConfig {
            field: "output_format".into(),
            reason: "PGM/PPM cannot preserve alpha; use PAM or PNG".into(),
        });
    }
    // Raw formats have an unavoidable payload cost. Avoid allocating a converted
    // 8K canvas or writing a single row if even the pixels alone cannot fit.
    let bytes_per_pixel = match format {
        Farbfeld => 8,
        Pgm => 1,
        Ppm => 3,
        Pam => img.color().bytes_per_pixel(),
        _ => 0,
    };
    let pixels = u64::from(img.width()) * u64::from(img.height());
    if pixels.saturating_mul(bytes_per_pixel.into()) >= limit as u64 {
        return Ok(None);
    }
    let converted = match format {
        Farbfeld if img.as_rgba16().is_none() => Some(DynamicImage::ImageRgba16(img.to_rgba16())),
        Pgm if img.as_luma8().is_none() => Some(DynamicImage::ImageLuma8(img.to_luma8())),
        Ppm if img.as_rgb8().is_none() => Some(DynamicImage::ImageRgb8(img.to_rgb8())),
        Qoi if img.as_rgb8().is_none() && img.as_rgba8().is_none() => {
            Some(if img.color().has_alpha() {
                DynamicImage::ImageRgba8(img.to_rgba8())
            } else {
                DynamicImage::ImageRgb8(img.to_rgb8())
            })
        }
        _ => None,
    };
    let img = converted.as_ref().unwrap_or(img);
    let mut writer = LimitedOutput::new(limit);
    let encoded = match format {
        // image's QOI wrapper first allocates the worst-case output. Stream directly instead.
        Qoi => qoi::Encoder::new(img.as_bytes(), img.width(), img.height())
            .and_then(|encoder| encoder.encode_to_stream(&mut writer))
            .map(|_| ())
            .map_err(|error| error.to_string()),
        Tga => img
            .write_with_encoder(image::codecs::tga::TgaEncoder::new(&mut writer))
            // An empty extension/developer directory and a Targa 2.0 signature.
            .and_then(|()| Ok(writer.write_all(b"\0\0\0\0\0\0\0\0TRUEVISION-XFILE.\0")?))
            .map_err(|error| error.to_string()),
        Farbfeld => img
            .write_with_encoder(image::codecs::farbfeld::FarbfeldEncoder::new(&mut writer))
            .map_err(|error| error.to_string()),
        Pgm | Ppm | Pam => {
            let subtype = match format {
                Pgm => PnmSubtype::Graymap(SampleEncoding::Binary),
                Ppm => PnmSubtype::Pixmap(SampleEncoding::Binary),
                _ => PnmSubtype::ArbitraryMap,
            };
            img.write_with_encoder(PnmEncoder::new(&mut writer).with_subtype(subtype))
                .map_err(|error| error.to_string())
        }
        _ => {
            return Err(CompressionError::UnsupportedFormat {
                detected: format.extension().into(),
                fallback: None,
            })
        }
    };
    if writer.exceeded {
        return Ok(None);
    }
    encoded.map_err(|detail| CompressionError::EncodeFailed {
        format: format.extension().into(),
        detail,
    })?;
    Ok(Some(writer.bytes))
}
