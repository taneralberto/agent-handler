//! Shared library surface for the `agenthd` crate.
//!
//! This library exposes the business modules (`store`, `workflows`,
//! `agent`, `models`, `tools`) consumed by the web GUI backend that
//! depends on `agenthd` by path. Keeping the logic here preserves a
//! single source of truth without duplicating store, workflow, or
//! agent resolution rules.

pub mod agent;
mod model_selector;
pub mod models;
pub mod operation;
pub mod store;
pub mod tools;
pub mod workflows;
