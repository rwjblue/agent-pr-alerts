//! Shared watch model, GitHub reconciliation, and local service for the CLI.

#[cfg(not(unix))]
compile_error!("Agent PR Alerts currently supports macOS and Linux.");

pub mod github;
pub mod model;
mod poller;
pub mod protocol;
pub mod script;
pub mod service;
pub mod store;
pub mod wake;
