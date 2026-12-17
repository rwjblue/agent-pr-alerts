use crate::{
    model::{Delivery, Group, Until},
    wake::WakeConfig,
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use std::time::Duration;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt};

// Application framing changed at the managed baseline. Control evolves separately.
pub const VERSION: u16 = 2;
pub const CONTROL_VERSION: u16 = 1;
pub const DRAIN_GRACE: Duration = Duration::from_millis(150);
const MAX_FRAME: usize = 4 * 1024 * 1024;

pub fn generation() -> i64 {
    #[cfg(debug_assertions)]
    if let Ok(value) = std::env::var("AGENT_PR_ALERTS_TEST_GENERATION")
        && let Ok(value) = value.parse::<u32>()
        && value != 0
    {
        return i64::from(value);
    }
    let major: u16 = env!("CARGO_PKG_VERSION_MAJOR")
        .parse()
        .expect("release major");
    let minor: u16 = env!("CARGO_PKG_VERSION_MINOR")
        .parse()
        .expect("release minor");
    let patch: u16 = env!("CARGO_PKG_VERSION_PATCH")
        .parse()
        .expect("release patch");
    (i64::from(major) << 32) | (i64::from(minor) << 16) | i64::from(patch)
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ControlEnvelope {
    pub control: u16,
    #[serde(flatten)]
    pub request: ControlRequest,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum ControlRequest {
    Hello,
    PrepareUpgrade {
        instance: String,
        target_generation: i64,
    },
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct Hello {
    pub release: String,
    pub generation: i64,
    pub rpc: Vec<u16>,
    pub schema: i64,
    pub instance: String,
    pub pause_epoch: i64,
    pub phase: Phase,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Ready,
    Draining,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ControlReply {
    Hello { hello: Hello },
    Draining { grace_ms: u64 },
    Drained,
    Error { message: String },
}

#[derive(Serialize, Deserialize)]
pub struct Envelope {
    pub version: u16,
    pub instance: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pause_epoch: Option<i64>,
    #[serde(flatten)]
    pub request: Request,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Request {
    Add {
        target: String,
        consumer: String,
        // Older clients sent a duration even for the default. Preserve a
        // fixed deadline for those requests, including an explicit 7d.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ttl: Option<i64>,
        until: Until,
        groups: Vec<Group>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        all_groups: bool,
    },
    // A separate operation is intentional: old daemons must not interpret
    // a request for a landing commit as a request to watch the PR itself.
    AddCommit {
        target: String,
        consumer: String,
        ttl: i64,
        merge_commit: bool,
    },
    // A second op keeps older daemons from silently dropping the script.
    AddScript {
        target: String,
        script: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ttl: Option<i64>,
        until: Option<Until>,
        groups: Vec<Group>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        all_groups: bool,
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
    Resume,
    Stop,
    WakeConfigure {
        config: WakeConfig,
        #[serde(default)]
        retarget: bool,
    },
    WakeCutover {
        consumer: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        config: Option<WakeConfig>,
        #[serde(default)]
        retarget: bool,
    },
    WakeRollback {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        consumer: Option<String>,
    },
    WakeDrain {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        delivery_id: Option<i64>,
    },
    WakeRotateIncarnation,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Frame {
    Ok { value: Value },
    Event { delivery: Box<Delivery> },
    End,
    NotAdmitted { message: String },
    Updating,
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
    ensure!(bytes <= max, "oversized local protocol frame");
    if line.last() != Some(&b'\n') {
        return Err(std::io::Error::new(
            std::io::ErrorKind::UnexpectedEof,
            "local protocol frame was truncated",
        )
        .into());
    }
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

pub fn transport_closed(err: &anyhow::Error) -> bool {
    use std::io::ErrorKind::{BrokenPipe, ConnectionAborted, ConnectionReset, UnexpectedEof};
    err.downcast_ref::<std::io::Error>().is_some_and(|e| {
        matches!(
            e.kind(),
            BrokenPipe | ConnectionAborted | ConnectionReset | UnexpectedEof
        )
    })
}

pub async fn response(reader: &mut (impl AsyncBufRead + Unpin)) -> Result<Option<Frame>> {
    read(reader, MAX_FRAME).await
}
