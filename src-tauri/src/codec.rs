use crate::error::{ApiError, Result};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
enum LineEnding {
    Lf,
    Crlf,
    Cr,
}

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Snapshot {
    pub(crate) revision: u64,
    text: String,
    bom: bool,
    line_endings: Vec<LineEnding>,
}

impl Snapshot {
    pub(crate) fn decode(bytes: &[u8]) -> Result<Self> {
        let (bom, bytes) = match bytes.strip_prefix(b"\xef\xbb\xbf") {
            Some(bytes) => (true, bytes),
            None => (false, bytes),
        };
        let source = std::str::from_utf8(bytes)
            .map_err(|_| ApiError::new("encoding", "文件不是 UTF-8 编码。"))?;
        let mut text = String::with_capacity(source.len());
        let mut line_endings = Vec::new();
        let mut last = 0;
        let mut at = 0;

        while at < bytes.len() {
            let (ending, length) = match bytes[at] {
                b'\r' if bytes.get(at + 1) == Some(&b'\n') => (LineEnding::Crlf, 2),
                b'\r' => (LineEnding::Cr, 1),
                b'\n' => (LineEnding::Lf, 1),
                _ => {
                    at += 1;
                    continue;
                }
            };
            text.push_str(&source[last..at]);
            text.push('\n');
            line_endings.push(ending);
            at += length;
            last = at;
        }
        text.push_str(&source[last..]);

        Ok(Self {
            revision: 0,
            text,
            bom,
            line_endings,
        })
    }

    pub(crate) fn validate(&self) -> Result<()> {
        if self.text.contains('\r')
            || self.text.bytes().filter(|&byte| byte == b'\n').count() != self.line_endings.len()
        {
            return Err(ApiError::new("invalid", "正文与行尾记录不一致。"));
        }
        Ok(())
    }

    pub(crate) fn encode(&self) -> Result<Vec<u8>> {
        self.validate()?;
        let mut bytes = Vec::with_capacity(self.text.len() + 3);
        if self.bom {
            bytes.extend_from_slice(b"\xef\xbb\xbf");
        }
        let mut lines = self.text.split('\n');
        let mut previous = None;
        for ending in &self.line_endings {
            let line = lines.next().unwrap_or_default();
            bytes.extend_from_slice(line.as_bytes());
            bytes.extend_from_slice(match ending {
                // CR followed immediately by LF is decoded as one CRLF. Use
                // CR followed by CRLF to retain both logical line breaks.
                LineEnding::Lf if line.is_empty() && previous == Some(&LineEnding::Cr) => b"\r\n",
                LineEnding::Lf => b"\n",
                LineEnding::Crlf => b"\r\n",
                LineEnding::Cr => b"\r",
            });
            previous = Some(ending);
        }
        bytes.extend_from_slice(lines.next().unwrap_or_default().as_bytes());
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::{LineEnding, Snapshot};

    #[test]
    fn codec_round_trips_bom_mixed_endings_unicode_and_final_line() {
        for original in [
            b"\xef\xbb\xbf#\r\n\xe4\xb8\xad\xe6\x96\x87\n\r\n\xf0\x9f\x93\x9d".as_slice(),
            b"line\nline\rline\r\n".as_slice(),
            b"".as_slice(),
            b"\xef\xbb\xbf".as_slice(),
        ] {
            let snapshot = Snapshot::decode(original).unwrap();
            assert!(!snapshot.text.contains('\r'));
            assert_eq!(snapshot.encode().unwrap(), original);
        }
        assert_eq!(Snapshot::decode(&[0xff]).unwrap_err().code, "encoding");
    }

    #[test]
    fn codec_preserves_both_breaks_when_cr_and_lf_become_adjacent() {
        let mut snapshot = Snapshot::decode(b"a\rb\nc").unwrap();
        snapshot.text.remove(2);
        let encoded = snapshot.encode().unwrap();
        assert_eq!(encoded, b"a\r\r\nc");
        let restored = Snapshot::decode(&encoded).unwrap();
        assert_eq!(restored.text, "a\n\nc");
        assert_eq!(restored.line_endings, [LineEnding::Cr, LineEnding::Crlf]);
    }
}
