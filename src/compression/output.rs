use std::io::{self, Cursor, Seek, SeekFrom, Write};

/// Stop an encoder as soon as it cannot beat the current candidate.
/// A capacity miss is a normal fallback; a failed allocation is not.
pub(super) struct LimitedOutput {
    pub bytes: Vec<u8>,
    pub exceeded: bool,
    limit: usize,
    position: usize,
}

impl LimitedOutput {
    pub fn new(limit: usize) -> Self {
        Self {
            bytes: Vec::new(),
            exceeded: false,
            limit,
            position: 0,
        }
    }

    fn over_limit(&mut self) -> io::Error {
        self.exceeded = true;
        io::Error::other("output exceeds the size budget")
    }
}

// TIFF and some other container writers backpatch offsets after writing pixels.
impl Seek for LimitedOutput {
    fn seek(&mut self, from: SeekFrom) -> io::Result<u64> {
        let mut cursor = Cursor::new(self.bytes.as_slice());
        cursor.set_position(self.position as u64);
        let next = cursor.seek(from)?;
        if next > self.limit as u64 {
            return Err(self.over_limit());
        }
        self.position = next as usize;
        Ok(next)
    }
}

impl Write for LimitedOutput {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.exceeded || bytes.len() > self.limit - self.position {
            return Err(self.over_limit());
        }
        let needed = self.position + bytes.len();
        if needed > self.bytes.capacity() {
            let capacity = self
                .bytes
                .capacity()
                .saturating_mul(2)
                .max(4096)
                .max(needed)
                .min(self.limit);
            // Repeated moves of large vectors leave unreclaimable high-water
            // pages in WASM. Try one bounded reservation after 16 MiB of output.
            let reserved = cfg!(target_arch = "wasm32")
                && self.bytes.capacity() >= 16 * 1024 * 1024
                && self.limit <= crate::config::MAX_INPUT_BYTES
                && self
                    .bytes
                    .try_reserve_exact(self.limit - self.bytes.len())
                    .is_ok();
            if !reserved {
                self.bytes
                    .try_reserve_exact(capacity - self.bytes.len())
                    .map_err(|error| io::Error::new(io::ErrorKind::OutOfMemory, error))?;
            }
        }
        if self.position == self.bytes.len() {
            self.bytes.extend_from_slice(bytes);
        } else if !bytes.is_empty() {
            if needed > self.bytes.len() {
                self.bytes.resize(needed, 0);
            }
            self.bytes[self.position..needed].copy_from_slice(bytes);
        }
        self.position = needed;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
