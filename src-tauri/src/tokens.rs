// 不透明文件令牌仓库：前端只持有随机 token，永不接触本机文件路径；
// 文件内容变化通过 SHA-256 复核（选择时记录哈希，导入/运行前重读并比对）。
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};

pub const MAX_TOKENS: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileKind {
    Script,
    Market,
}

#[derive(Debug, Clone)]
pub struct FileEntry {
    pub path: PathBuf,
    pub filename: String,
    #[allow(dead_code)]
    pub size: u64,
    pub sha256: String,
    pub kind: FileKind,
}

pub struct TokenStore {
    entries: HashMap<String, FileEntry>,
    order: VecDeque<String>,
    counter: u64,
}

impl Default for TokenStore {
    fn default() -> Self {
        Self::new()
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut s = String::with_capacity(64);
    for b in digest.iter() {
        s.push_str(&format!("{:02x}", b));
    }
    s
}

impl TokenStore {
    pub fn new() -> Self {
        Self { entries: HashMap::new(), order: VecDeque::new(), counter: 0 }
    }

    pub fn insert(&mut self, entry: FileEntry) -> String {
        self.counter += 1;
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        let mut h = Sha256::new();
        h.update(format!("{}:{}:{}:{}:{}", std::process::id(), self.counter, nanos, entry.filename, entry.path.display()).as_bytes());
        let token = sha256_hex(&h.finalize())[..32].to_string();
        self.entries.insert(token.clone(), entry);
        self.order.push_back(token.clone());
        while self.order.len() > MAX_TOKENS {
            if let Some(old) = self.order.pop_front() {
                self.entries.remove(&old);
            }
        }
        token
    }

    pub fn get(&self, token: &str) -> Option<FileEntry> {
        self.entries.get(token).cloned()
    }

    #[allow(dead_code)]
    pub fn len(&self) -> usize {
        self.entries.len()
    }
}

pub fn is_valid_token(token: &str) -> bool {
    token.len() == 32 && token.chars().all(|c| c.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(name: &str) -> FileEntry {
        FileEntry { path: PathBuf::from(format!("/tmp/{name}")), filename: name.into(), size: 3, sha256: sha256_hex(b"abc"), kind: FileKind::Script }
    }

    #[test]
    fn insert_get_and_token_shape() {
        let mut s = TokenStore::new();
        let t = s.insert(entry("a.py"));
        assert_eq!(t.len(), 32);
        assert!(is_valid_token(&t));
        let e = s.get(&t).expect("entry");
        assert_eq!(e.filename, "a.py");
        assert!(s.get("nope").is_none());
        assert!(!is_valid_token("../../etc/passwd"));
    }

    #[test]
    fn evicts_oldest_beyond_limit() {
        let mut s = TokenStore::new();
        let first = s.insert(entry("first.py"));
        for i in 0..MAX_TOKENS {
            s.insert(entry(&format!("f{i}.py")));
        }
        assert_eq!(s.len(), MAX_TOKENS);
        assert!(s.get(&first).is_none());
    }

    #[test]
    fn sha256_known_vector() {
        assert_eq!(sha256_hex(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }
}
