use crate::model::{Delivery, Group, Until};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use std::time::Duration;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const VERSION: u16 = 1;
const MAX_FRAME: usize = 4 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
pub struct Envelope {
    pub version: u16,
    #[serde(flatten)]
    pub request: Request,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Request {
    Add {
        target: String,
        consumer: String,
        ttl: i64,
        until: Until,
        groups: Vec<Group>,
    },
    // A separate operation is intentional: old daemons must not interpret
    // a request for a landing commit as a request to watch the PR itself.
    AddCommit {
        target: String,
        consumer: String,
        ttl: i64,
        merge_commit: bool,
    },
    List {
        consumer: String,
        history: bool,
    },
    Remove {
        target: String,
        consumer: String,
    },
    Inbox {
        consumer: String,
        limit: u32,
        history: bool,
    },
    Count {
        consumer: String,
    },
    Show {
        consumer: String,
        id: i64,
        body: bool,
    },
    Ack {
        consumer: String,
        ids: Vec<i64>,
    },
    Follow {
        consumer: String,
    },
    Status,
    Stop,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Frame {
    Ok { value: Value },
    Event { delivery: Box<Delivery> },
    End,
    Error { message: String },
}

pub async fn read<T: DeserializeOwned>(
    reader: &mut (impl AsyncBufRead + Unpin),
    max: usize,
) -> Result<Option<T>> {
    let mut line = Vec::new();
    let bytes = (&mut *reader)
        .take((max + 1) as u64)
        .read_until(b'\n', &mut line)
        .await?;
    if bytes == 0 {
        return Ok(None);
    }
    ensure!(
        bytes <= max && line.last() == Some(&b'\n'),
        "bad or oversized local protocol frame"
    );
    Ok(Some(
        serde_json::from_slice(&line).context("invalid local protocol JSON")?,
    ))
}

pub async fn send(writer: &mut (impl AsyncWrite + Unpin), frame: &impl Serialize) -> Result<()> {
    let mut bytes = serde_json::to_vec(frame)?;
    ensure!(
        bytes.len() < MAX_FRAME,
        "local protocol result too large; request fewer items"
    );
    bytes.push(b'\n');
    tokio::time::timeout(Duration::from_secs(5), writer.write_all(&bytes)).await??;
    Ok(())
}

pub async fn response(reader: &mut (impl AsyncBufRead + Unpin)) -> Result<Option<Frame>> {
    read(reader, MAX_FRAME).await
}
