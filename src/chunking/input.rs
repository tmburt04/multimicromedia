use crate::analysis;
use crate::compression;
use crate::config::{CompressionConfig, MAX_INPUT_BYTES, MAX_INPUT_SIZE_MB};
use crate::detection::{FileAnalysis, FileFormat};
use crate::error::CompressionError;
use crate::result::CompressionResult;
use js_sys::Uint8Array;
use std::borrow::Cow;
use wasm_bindgen::prelude::*;

/// A single, size-checked source for ordered chunks from a File or readable stream.
/// Codecs still see the whole file. `compress` consumes the input, even on error.
#[wasm_bindgen]
pub struct CompressionInput {
    bytes: Vec<u8>,
    expected: usize,
    analysis: Option<FileAnalysis>,
}

pub(crate) fn input_size(data: &Uint8Array) -> Result<usize, CompressionError> {
    if !data.is_instance_of::<Uint8Array>() {
        return Err(CompressionError::InvalidInput {
            reason: "expected a Uint8Array".into(),
        });
    }
    Ok(data.length() as usize)
}

pub(crate) fn validate_size(size: usize) -> Result<(), CompressionError> {
    if size == 0 || size > MAX_INPUT_BYTES {
        return Err(CompressionError::InvalidConfig {
            field: "input".into(),
            reason: format!("file is {size} bytes; expected 1 byte to {MAX_INPUT_SIZE_MB} MiB ({MAX_INPUT_BYTES} bytes)"),
        });
    }
    Ok(())
}

const PREFIX: usize = 64 * 1024;

fn preview(data: &Uint8Array, size: usize) -> Option<FileFormat> {
    if size <= PREFIX {
        return Some(FileFormat::detect(&data.to_vec()));
    }
    let head = data.subarray(0, PREFIX as u32).to_vec();
    let tail = data.subarray(size as u32 - 18, size as u32).to_vec();
    let format = FileFormat::detect_preview(&head, &tail);
    // At most 64 Ogg pages can be inspected by the signature parser.
    if format.is_none() && head.starts_with(b"OggS") {
        let prefix = data.subarray(0, 64 * 65_307).to_vec();
        return Some(FileFormat::detect(&prefix));
    }
    format
}

pub(crate) fn detect_array(data: &Uint8Array) -> Result<FileFormat, JsValue> {
    if let Some(format) = preview(data, input_size(data)?) {
        return Ok(format);
    }
    Ok(FileFormat::detect(
        &CompressionInput::from_array(data)?.bytes,
    ))
}

/// Files and video containers expose signature-only metadata. For direct JS
/// callers, avoid allocating an entire large file just to inspect its header.
pub(crate) fn analyze_array(data: &Uint8Array, archive: bool) -> Result<FileAnalysis, JsValue> {
    crate::init_panic_hook();
    let size = input_size(data)?;
    validate_size(size)?;
    if archive {
        return Ok(FileAnalysis::new(detect_array(data)?, size as u64));
    }
    if size > PREFIX {
        if let Some(format) = preview(data, size) {
            if format.is_file() || format.is_video() {
                return Ok(FileAnalysis::new(format, size as u64));
            }
        }
    }
    Ok(analysis::analyze_file(
        &CompressionInput::from_array(data)?.bytes,
    )?)
}

impl CompressionInput {
    pub(crate) fn from_array(data: &Uint8Array) -> Result<Self, JsValue> {
        let mut input = Self::new(input_size(data)? as f64)?;
        input.append(data)?;
        Ok(input)
    }

    fn ensure_complete(&self) -> Result<(), CompressionError> {
        if self.bytes.len() != self.expected {
            return Err(CompressionError::InvalidInput {
                reason: format!(
                    "incomplete file: received {} of {} bytes",
                    self.bytes.len(),
                    self.expected
                ),
            });
        }
        Ok(())
    }

    fn for_config(&self, config: &CompressionConfig) -> Result<FileAnalysis, CompressionError> {
        self.ensure_complete()?;
        analysis::analyze_for_config(&self.bytes, config)
    }

    fn metadata(&mut self) -> Result<&FileAnalysis, CompressionError> {
        self.ensure_complete()?;
        Ok(match self.analysis {
            Some(ref info) => info,
            None => self.analysis.insert(analysis::analyze_file(&self.bytes)?),
        })
    }

    pub(crate) fn preflight(
        &mut self,
        config: &CompressionConfig,
    ) -> Result<crate::result::ValidationResult, CompressionError> {
        let archive;
        let analysis = if config
            .output_format
            .is_some_and(crate::config::OutputFormat::is_archive)
        {
            archive = self.for_config(config)?;
            &archive
        } else {
            self.metadata()?
        };
        Ok(crate::validation::validate_config_for_input(
            config, analysis,
        ))
    }

    pub(crate) async fn run(
        mut self,
        config: CompressionConfig,
    ) -> Result<CompressionResult, JsValue> {
        let analysis = match self.analysis.take() {
            Some(info) => info,
            None => self.for_config(&config)?,
        };
        compression::compress_input(Cow::Owned(self.bytes), &analysis, &config)
            .await
            .map_err(Into::into)
    }
}

#[wasm_bindgen]
impl CompressionInput {
    #[wasm_bindgen(constructor)]
    pub fn new(size: f64) -> Result<CompressionInput, JsValue> {
        crate::init_panic_hook();
        if size.fract() != 0.0 || size < 0.0 {
            return Err(CompressionError::InvalidInput {
                reason: "expected an integer byte length".into(),
            }
            .into());
        }
        let expected = size as usize;
        validate_size(expected)?;
        let mut bytes = Vec::new();
        bytes
            .try_reserve_exact(expected)
            .map_err(|_| CompressionError::MemoryLimitExceeded)?;
        Ok(Self {
            bytes,
            expected,
            analysis: None,
        })
    }

    /// Copy the next consecutive bytes directly into the reserved WASM buffer.
    pub fn append(&mut self, chunk: &Uint8Array) -> Result<(), JsValue> {
        let count = input_size(chunk)?;
        let offset = self.bytes.len();
        if count > self.expected - offset {
            return Err(CompressionError::InvalidInput {
                reason: format!(
                    "chunk of {count} bytes exceeds the remaining {} bytes",
                    self.expected - offset
                ),
            }
            .into());
        }
        self.bytes.resize(offset + count, 0);
        chunk.copy_to(&mut self.bytes[offset..]);
        Ok(())
    }

    /// Inspect a complete input once. The same metadata is used at compression time.
    pub fn analyze(&mut self) -> Result<JsValue, JsValue> {
        Ok(crate::analysis_to_js(self.metadata()?))
    }

    /// File-aware validation without another JavaScript-to-WASM file copy.
    pub fn validate_config(&mut self, config_json: &str) -> Result<JsValue, JsValue> {
        let config = CompressionConfig::from_json(config_json)?;
        let result = config.validate(None);
        if !result.valid {
            return crate::validation_json(&result);
        }
        crate::validation_json(&self.preflight(&config)?)
    }

    pub async fn compress(self, config_json: &str) -> Result<CompressionResult, JsValue> {
        self.run(crate::parse_config(config_json)?).await
    }
}
