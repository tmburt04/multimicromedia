use crate::compression::audio::{append_trim_args, encode_bounded, execute_ffmpeg};
use crate::config::{CompressionConfig, OutputFormat};
use crate::error::{CompressionError, Result};
use image::DynamicImage;

pub async fn compress_avif(
    data: &[u8],
    config: &CompressionConfig,
    output_format: Option<OutputFormat>,
) -> Result<Vec<u8>> {
    transcode_heif(data, config, output_format.unwrap_or(OutputFormat::Webp)).await
}

pub(super) async fn transcode_heif(
    data: &[u8],
    config: &CompressionConfig,
    output: OutputFormat,
) -> Result<Vec<u8>> {
    let info = if crate::detection::FileFormat::detect(data) == crate::detection::FileFormat::Avif {
        analyze_avif(data)
    } else {
        analyze_heic(data)
    };
    if !info.is_valid {
        return Err(CompressionError::DecodeFailed {
            format: "HEIF".into(),
            detail: "invalid HEIF container".into(),
        });
    }
    if info.has_grid || info.is_sequence || info.has_alpha {
        if config.output_format.is_some() || config.resize.is_some() || config.crop.is_some() {
            return Err(CompressionError::UnsupportedFormat {
                detected: "HEIF grid, sequence or alpha plane".into(),
                fallback: Some("a decoder that preserves all tiles, frames and alpha".into()),
            });
        }
        return Ok(data.to_vec());
    }
    let img = decode_frame(data, config, false).await?;
    let encoded = super::transform_and_encode(
        img,
        super::RasterMetadata::default(),
        output,
        config,
        data.len(),
    )
    .await?;
    Ok(encoded.unwrap_or_else(|| data.to_vec()))
}

/// Decode one display frame. Uppercase V excludes attached artwork on videos.
pub(super) async fn decode_frame(
    data: &[u8],
    config: &CompressionConfig,
    video: bool,
) -> Result<DynamicImage> {
    let mut args = Vec::new();
    if video {
        append_trim_args(&mut args, config);
        args.extend(["-map".into(), "0:V:0".into()]);
    }
    args.extend(
        [
            "-an",
            "-frames:v",
            "1",
            "-c:v",
            "png",
            "-compression_level",
            "1",
            "-f",
            "image2",
        ]
        .map(String::from),
    );
    let decoded = execute_ffmpeg(data, &args).await?;
    if !decoded.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err(CompressionError::FfmpegFailed {
            detail: "expected a decoded PNG frame".into(),
        });
    }
    super::decode_image(&decoded)
}

pub(crate) fn avif_args(config: &CompressionConfig) -> Vec<String> {
    let settings = config.get_avif_config();
    let crf = (u16::from(100 - settings.quality.min(100)) * 63 + 50) / 100;
    let mut args = [
        "-frames:v",
        "1",
        "-an",
        "-c:v",
        "libaom-av1",
        "-still-picture",
        "1",
        "-pix_fmt",
        "yuv420p",
        "-threads",
        "2",
        "-f",
        "avif",
    ]
    .map(String::from)
    .to_vec();
    args.extend([
        "-crf".into(),
        crf.to_string(),
        "-cpu-used".into(),
        settings.speed.min(8).to_string(),
    ]);
    if !config.preserve_metadata {
        args.extend(["-map_metadata".into(), "-1".into()]);
    }
    args
}

/// Use a fast, lossless intermediate only when the image needs normalization.
pub(super) fn prepare_avif(img: &DynamicImage) -> Result<Vec<u8>> {
    if super::has_transparency(img) {
        return Err(CompressionError::InvalidConfig {
            field: "output_format".into(),
            reason: "the AVIF bridge cannot preserve transparent pixels; use PNG or WebP".into(),
        });
    }
    super::png::bridge_frame(img)
}

pub(super) async fn encode_avif(
    data: &[u8],
    limit: usize,
    config: &CompressionConfig,
) -> Result<Option<Vec<u8>>> {
    crate::progress::stage("avif", "Encoding AVIF", "Writing one AV1 still image.");
    let encoded = encode_bounded(data, &avif_args(config), limit).await?;
    if encoded
        .as_ref()
        .is_some_and(|bytes| !crate::detection::isobmff_brands(bytes).any(|brand| brand == b"avif"))
    {
        return Err(CompressionError::FfmpegFailed {
            detail: "the bridge did not return an AVIF still image".into(),
        });
    }
    Ok(encoded)
}

/// Analyze AVIF file structure (ISOBMFF container)
pub fn analyze_avif(data: &[u8]) -> IsobmffInfo {
    analyze_isobmff(data, &[b"avif", b"avis", b"mif1"])
}

/// Analyze HEIC file structure (ISOBMFF container)
pub fn analyze_heic(data: &[u8]) -> IsobmffInfo {
    analyze_isobmff(
        data,
        &[
            b"heic", b"heix", b"hevc", b"hevx", b"mif1", b"msf1", b"heif",
        ],
    )
}

/// Common ISOBMFF (ISO Base Media File Format) analysis for AVIF/HEIC
fn analyze_isobmff(data: &[u8], valid_brands: &[&[u8; 4]]) -> IsobmffInfo {
    let mut info = IsobmffInfo::default();
    for brand in crate::detection::isobmff_brands(data) {
        info.is_valid |= valid_brands.iter().any(|valid| brand == *valid);
        info.is_sequence |= matches!(brand, b"avis" | b"msf1" | b"hevc" | b"hevx");
    }
    if !info.is_valid {
        return info;
    }
    let mut properties = ImageProperties::default();
    let mut remaining_boxes = 16_384;
    if !read_property_boxes(data, 0, &mut remaining_boxes, &mut properties) {
        info.is_valid = false;
        return info;
    }
    // HEIF can contain tiles, thumbnails and auxiliary images. Without resolving
    // item-property associations, differing extents cannot identify the canvas.
    if !properties.ambiguous_dimensions {
        if let Some((width, height)) = properties.dimensions {
            info.width = width;
            info.height = height;
        }
    }
    info.bit_depth = properties.bit_depth;
    info.channels = properties.channels;
    info.has_alpha = properties.has_alpha || properties.channels >= 4;
    info.is_hdr = properties.hdr == Some(true);
    info.has_grid = properties.has_grid;
    info
}

#[derive(Default)]
struct ImageProperties {
    dimensions: Option<(u32, u32)>,
    ambiguous_dimensions: bool,
    bit_depth: u8,
    channels: u8,
    has_alpha: bool,
    hdr: Option<bool>,
    has_grid: bool,
}

fn read_property_boxes(
    mut bytes: &[u8],
    depth: u8,
    remaining: &mut usize,
    properties: &mut ImageProperties,
) -> bool {
    if depth > 16 {
        return false;
    }
    while !bytes.is_empty() {
        if bytes.len() < 8 || *remaining == 0 {
            return false;
        }
        *remaining -= 1;
        let short_size = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
        let (box_size, header_size) = match short_size {
            0 => (bytes.len(), 8),
            1 => {
                let Some(large_size) = bytes.get(8..16) else {
                    return false;
                };
                let size = u64::from_be_bytes(large_size.try_into().expect("eight-byte slice"));
                let Ok(size) = usize::try_from(size) else {
                    return false;
                };
                (size, 16)
            }
            size => (size as usize, 8),
        };
        if box_size < header_size || box_size > bytes.len() {
            return false;
        }
        let kind = &bytes[4..8];
        let payload = &bytes[header_size..box_size];
        match kind {
            b"iinf" => {
                let Some(&version) = payload.first() else {
                    return false;
                };
                let Some(children) = payload.get(if version == 0 { 6 } else { 8 }..) else {
                    return false;
                };
                if !read_property_boxes(children, depth + 1, remaining, properties) {
                    return false;
                }
            }
            b"infe" if !payload.is_empty() => {
                let item_type = match payload[0] {
                    2 => payload.get(8..12),
                    3 => payload.get(10..14),
                    _ => None,
                };
                properties.has_grid |= item_type == Some(b"grid");
            }
            b"meta" => {
                let Some(children) = payload.get(4..) else {
                    return false;
                };
                if !read_property_boxes(children, depth + 1, remaining, properties) {
                    return false;
                }
            }
            b"iprp" | b"ipco"
                if !read_property_boxes(payload, depth + 1, remaining, properties) =>
            {
                return false;
            }
            b"ispe" if payload.len() >= 12 && payload[0] == 0 => {
                let width = u32::from_be_bytes([payload[4], payload[5], payload[6], payload[7]]);
                let height = u32::from_be_bytes([payload[8], payload[9], payload[10], payload[11]]);
                if width != 0 && height != 0 {
                    match properties.dimensions {
                        Some(previous) if previous != (width, height) => {
                            properties.ambiguous_dimensions = true
                        }
                        None => properties.dimensions = Some((width, height)),
                        _ => {}
                    }
                }
            }
            b"pixi" if payload.len() >= 5 && payload[0] == 0 => {
                let channels = payload[4];
                let Some(depths) = payload.get(5..5 + channels as usize) else {
                    return false;
                };
                properties.channels = properties.channels.max(channels);
                properties.bit_depth = depths.iter().copied().fold(properties.bit_depth, u8::max);
            }
            // Alpha is often a separate monochrome item, not channel four in pixi.
            b"auxC" if payload.len() > 4 => {
                let kind = payload[4..].split(|byte| *byte == 0).next();
                properties.has_alpha |= matches!(
                    kind,
                    Some(
                        b"urn:mpeg:mpegB:cicp:systems:auxiliary:alpha"
                            | b"urn:mpeg:hevc:2015:auxid:1"
                    )
                );
            }
            b"colr" if payload.len() >= 11 && &payload[..4] == b"nclx" => {
                let primaries = u16::from_be_bytes([payload[4], payload[5]]);
                let transfer = u16::from_be_bytes([payload[6], payload[7]]);
                let hdr = primaries == 9 && matches!(transfer, 16 | 18);
                properties.hdr = Some(properties.hdr.unwrap_or(true) && hdr);
            }
            _ => {}
        }
        bytes = &bytes[box_size..];
    }
    true
}

#[derive(Debug, Default)]
pub struct IsobmffInfo {
    pub width: u32,
    pub height: u32,
    pub bit_depth: u8,
    pub channels: u8,
    pub is_valid: bool,
    pub is_sequence: bool,
    pub has_alpha: bool,
    pub is_hdr: bool,
    pub has_grid: bool,
}

/// Legacy alias for compatibility
pub type AvifInfo = IsobmffInfo;
