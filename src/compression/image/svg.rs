use crate::analysis::svg::{iter_embedded_images, parse_svg};
use crate::config::CompressionConfig;
use crate::detection::FileFormat;
use crate::error::{CompressionError, Result};
use base64::Engine;

pub async fn compress_svg(data: &[u8], config: &CompressionConfig) -> Result<Vec<u8>> {
    Ok(encode_svg(data, config)
        .await?
        .unwrap_or_else(|| data.to_vec()))
}

pub(crate) async fn encode_svg(data: &[u8], config: &CompressionConfig) -> Result<Option<Vec<u8>>> {
    let cfg = config.get_svg_config();
    let text = std::str::from_utf8(data).map_err(|_| CompressionError::DecodeFailed {
        format: "SVG".into(),
        detail: "invalid UTF-8".into(),
    })?;

    // Parse once, then release the tree before working on any embedded raster.
    let stripped = {
        let doc = parse_svg(text)?;
        let mut stripped = None;
        if cfg.minify && cfg.remove_comments {
            let mut offset = 0;
            for node in doc.descendants().filter(|node| node.is_comment()) {
                let range = node.range();
                let output = stripped.get_or_insert_with(String::new);
                output
                    .try_reserve_exact(text.len() - output.len())
                    .map_err(|_| CompressionError::MemoryLimitExceeded)?;
                output.push_str(&text[offset..range.start]);
                offset = range.end;
            }
            if let Some(output) = &mut stripped {
                output.push_str(&text[offset..]);
            }
        }
        stripped
    };

    if cfg.compress_embedded_images {
        let source = stripped.as_deref().unwrap_or(text);
        if let Some(output) = compress_embedded_images(source, config).await? {
            return Ok(Some(output.into_bytes()));
        }
    }
    Ok(stripped.map(String::into_bytes))
}

async fn compress_embedded_images(
    text: &str,
    config: &CompressionConfig,
) -> Result<Option<String>> {
    let mut embedded = config.clone();
    embedded.crop = None;
    embedded.resize = None;
    embedded.output_format = None;
    let mut output = String::new();
    let mut offset = 0;

    // A failed or mislabeled embedded image is left intact. Only allocate an
    // output string once a replacement is known to save bytes.
    for img in iter_embedded_images(text.as_bytes()) {
        let format = FileFormat::from_extension(img.format);
        if !matches!(
            format,
            FileFormat::Png | FileFormat::Jpeg | FileFormat::Webp | FileFormat::Gif
        ) || FileFormat::detect(&img.data) != format
        {
            continue;
        }
        let Ok(info) = crate::analysis::analyze_file(&img.data) else {
            continue;
        };
        let Ok(Some(bytes)) = super::encode_candidate(&img.data, &info, &embedded).await else {
            continue;
        };
        if bytes.len() >= img.data.len() || FileFormat::detect(&bytes) != format {
            continue;
        }
        let prefix = format!("data:{};base64,", format.mime_type());
        let Some(len) = base64::encoded_len(bytes.len(), true) else {
            continue;
        };
        if len.saturating_add(prefix.len()) >= img.length {
            continue;
        }
        if offset == 0 {
            output
                .try_reserve_exact(text.len())
                .map_err(|_| CompressionError::MemoryLimitExceeded)?;
        }
        output.push_str(&text[offset..img.offset]);
        output.push_str(&prefix);
        base64::engine::general_purpose::STANDARD.encode_string(&bytes, &mut output);
        offset = img.offset + img.length;
    }
    if offset == 0 {
        return Ok(None);
    }
    output.push_str(&text[offset..]);
    Ok(Some(output))
}

/// Heuristic only; does not run the encoder or account for actual comment lengths.
pub fn estimate_svg_compression(data: &[u8]) -> CompressionEstimate {
    let mut text_size = data.len();
    let mut embedded_image_count = 0;
    let mut embedded_image_bytes = 0usize;
    let mut embedded_savings = 0usize;
    for image in iter_embedded_images(data) {
        text_size = text_size.saturating_sub(image.length);
        embedded_image_count += 1;
        embedded_image_bytes = embedded_image_bytes.saturating_add(image.data.len());
        embedded_savings =
            embedded_savings.saturating_add((image.data.len() as f64 * 0.3) as usize);
    }
    let text_savings = (text_size as f64 * 0.2) as usize;
    CompressionEstimate {
        original_size: data.len(),
        estimated_size: data
            .len()
            .saturating_sub(embedded_savings.saturating_add(text_savings)),
        embedded_image_count,
        embedded_image_bytes,
    }
}

#[derive(Debug)]
pub struct CompressionEstimate {
    pub original_size: usize,
    pub estimated_size: usize,
    pub embedded_image_count: usize,
    pub embedded_image_bytes: usize,
}
