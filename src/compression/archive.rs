use super::output::LimitedOutput;
use crate::config::{CompressionConfig, OutputFormat};
use crate::detection::FileFormat;
use crate::error::{CompressionError, Result};
use flate2::write::{DeflateEncoder, GzEncoder};
use flate2::{Compression, CrcWriter};
use std::io::{self, Write};

pub(super) fn encode(
    data: &[u8],
    input: FileFormat,
    config: &CompressionConfig,
) -> Result<Option<Vec<u8>>> {
    let zip = config.output_format == Some(OutputFormat::Zip);
    if data.len() <= 20 || (!zip && input == FileFormat::Gzip) {
        return Ok(None);
    }
    let level = Compression::new(match config.quality {
        0..=25 => 1,
        26..=60 => 3,
        61..=85 => 6,
        _ => 9,
    });
    let mut output = LimitedOutput::new(data.len() - 1);
    let encoded = if zip {
        let default_name = format!("file.{}", input.extension());
        let name = config.zip_name.as_deref().unwrap_or(&default_name);
        write_zip(&mut output, data, name.as_bytes(), level)
    } else {
        let mut encoder = GzEncoder::new(&mut output, level);
        write_chunks(&mut encoder, data).and_then(|()| encoder.finish().map(|_| ()))
    };
    if output.exceeded {
        return Ok(None);
    }
    encoded.map_err(|error| match error.kind() {
        io::ErrorKind::OutOfMemory => CompressionError::MemoryLimitExceeded,
        _ => CompressionError::EncodeFailed {
            format: if zip { "ZIP" } else { "gzip" }.into(),
            detail: error.to_string(),
        },
    })?;
    Ok(Some(output.bytes))
}

fn write_chunks(writer: &mut impl Write, data: &[u8]) -> io::Result<()> {
    let mut progress = crate::progress::Counter::bytes(
        "archive",
        "Compressing file",
        "Writing a lossless archive.",
        data.len(),
    );
    for chunk in data.chunks(1024 * 1024) {
        writer.write_all(chunk)?;
        progress.advance(chunk.len());
    }
    Ok(())
}

/// One ZIP32 entry. The 200 MiB input limit and validated basename fit the
/// 32-bit sizes and 16-bit name length. No paths, extra fields or timestamps.
fn write_zip(
    output: &mut LimitedOutput,
    data: &[u8],
    name: &[u8],
    level: Compression,
) -> io::Result<()> {
    let mut local = [0u8; 30];
    local[..4].copy_from_slice(b"PK\x03\x04");
    local[4] = 20; // ZIP 2.0
    local[7] = 8; // UTF-8 (bit 11)
    local[8] = 8; // DEFLATE
    local[12] = 33; // DOS epoch, 1980-01-01
    local[22..26].copy_from_slice(&(data.len() as u32).to_le_bytes());
    local[26..28].copy_from_slice(&(name.len() as u16).to_le_bytes());
    output.write_all(&local)?;
    output.write_all(name)?;
    let start = output.bytes.len();
    let mut encoder = CrcWriter::new(DeflateEncoder::new(&mut *output, level));
    write_chunks(&mut encoder, data)?;
    let crc = encoder.crc().sum();
    encoder.into_inner().finish()?;
    let directory = output.bytes.len();
    local[14..18].copy_from_slice(&crc.to_le_bytes());
    local[18..22].copy_from_slice(&((directory - start) as u32).to_le_bytes());
    output.bytes[14..22].copy_from_slice(&local[14..22]);

    let mut central = [0u8; 46];
    central[..4].copy_from_slice(b"PK\x01\x02");
    central[4] = 20;
    central[6..32].copy_from_slice(&local[4..]);
    output.write_all(&central)?;
    output.write_all(name)?;
    let mut end = [0u8; 22];
    end[..4].copy_from_slice(b"PK\x05\x06");
    end[8] = 1;
    end[10] = 1;
    end[12..16].copy_from_slice(&((output.bytes.len() - directory) as u32).to_le_bytes());
    end[16..20].copy_from_slice(&(directory as u32).to_le_bytes());
    output.write_all(&end)
}
