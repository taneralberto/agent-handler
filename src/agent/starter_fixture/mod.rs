//! Test-only fixture: a registry of `Starter` definitions sourced
//! from a subset of `agents/*.md` at the repository root.
//! The fixture exists so unit tests have a way to populate a
//! test checkout without re-rendering markdown by hand; the
//! production binary never reads it.
//!
//! Lives at this depth (one level under `src/agent/`) so the
//! `include_str!` paths to the tracked `.md` files match the depth
//! of the historical `src/agent/bundled/mod.rs` module. The smoke
//! test under `tests/tools_install_smoke.rs` re-includes
//! `src/agent.rs` via `#[path = "../src/agent.rs"]`; inlining the
//! `include_str!` directly into `src/agent.rs` would change the
//! relative path resolution and break that re-include. The whole
//! fixture module is gated behind `#[cfg(test)]` so the production
//! binary carries zero starter bytes.

use crate::agent::Agent;

/// Test-only fixture: each starter definition embeds its
/// `agents/<name>.md` source via `include_str!`.
#[derive(Debug, Clone, Copy)]
pub struct Starter {
    pub name: &'static str,
    pub source: &'static str,
}

/// Test-only fixture: parse the markdown into an `Agent` so the
/// tests can drop a starter into the test checkout without
/// duplicating the render logic.
pub fn starter_agent(starter: &Starter) -> Agent {
    Agent::parse(starter.name, starter.source).expect("bundled starter markdown must parse")
}

/// Test-only fixture: six subagent starters plus the `lukateric`
/// primary in stable order. Tests use this fixture to populate a
/// tempdir checkout; the production binary never reads it.
pub const STARTERS: &[Starter] = &[
    Starter {
        name: "scout",
        source: include_str!("../../../agents/scout.md"),
    },
    Starter {
        name: "reviewer",
        source: include_str!("../../../agents/reviewer.md"),
    },
    Starter {
        name: "worker",
        source: include_str!("../../../agents/worker.md"),
    },
    Starter {
        name: "oracle",
        source: include_str!("../../../agents/oracle.md"),
    },
    Starter {
        name: "researcher",
        source: include_str!("../../../agents/researcher.md"),
    },
    Starter {
        name: "planner",
        source: include_str!("../../../agents/planner.md"),
    },
    Starter {
        name: "lukateric",
        source: include_str!("../../../agents/lukateric.md"),
    },
];

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::Mode;
    use sha2::{Digest, Sha256};

    fn sha256_hex(bytes: &[u8]) -> String {
        let mut hasher = Sha256::new();
        hasher.update(bytes);
        let digest = hasher.finalize();
        let mut out = String::with_capacity(64);
        for b in digest {
            out.push_str(&format!("{:02x}", b));
        }
        out
    }

    /// Pinned SHA-256 hashes, first captured before the bundled registry
    /// moved to the tracked `agents/*.md` markdown files. The .md
    /// files are the parseable source of truth; this table
    /// guarantees that `parse → render` is byte-faithful so the
    /// test fixtures stay observably identical to editing the .md
    /// directly. Refresh only the rows for intentional profile edits;
    /// regenerating other rows would mask unrelated byte-level drift.
    ///
    /// At that migration, the seven subagent prompt SHAs were preserved
    /// from the original baseline. The `rendered` SHAs were regenerated
    /// because the tracked `.md` frontmatter for those subagents was
    /// re-authored (model field populated, permissions re-tuned)
    /// after the original baseline was captured. The `pi` SHA for
    /// `scout` was likewise regenerated because its permission set
    /// changed and the Pi tool list / acceptanceRole now differ.
    /// `lukateric` replaced the retired `orchestrator`, with a new baseline.
    ///
    /// `rendered` SHAs for `oracle`, `planner`, and `lukateric`
    /// were refreshed once more because their `model` frontmatter
    /// field was updated from `openai/gpt-6-sol` to
    /// `openai/gpt-6.1-sol`. The causal proof: with the model
    /// overwritten back to `openai/gpt-6-sol` in memory (no .md
    /// touched), all 24 prompt/render/pi hashes for the 8 agents
    /// match the prior baseline; prompt and pi SHAs for the 3
    /// affected agents are unchanged because neither surface
    /// embeds the model. The 5 other profiles in that registry
    /// were byte-exact against the prior baseline, confirming the
    /// refresh is scoped to the 3 model-metadata edits.
    ///
    /// On 2026-10-04, the authorized five remaining model pins
    /// changed from `minimax/MiniMax-M3` to `openai/gpt-6.1-sol`.
    /// Only their rendered SHAs changed. The causal test below restores
    /// the old model in memory for the remaining applicable profiles.
    ///
    /// The `worker` and `lukateric` rows reflect consolidation of small
    /// tasks into `worker`, including the local QA rules in `lukateric`.
    const BASELINE: &[(&str, &str, &str, &str)] = &[
        (
            "scout",
            "14107db3afd025a1609582f2bf60d84339c1ed92fa32583e1488a8cb55509bb8",
            "980c2d449034f8f60a4a7a9c1c4d8abed225b23d9dd2754c98eb6f8c5028affc",
            "8f4b5a4bf49e0c206bf3010626855e136ef0795e5a548dd720e0ef8657ba5407",
        ),
        (
            "reviewer",
            "147ec6474ef98ba6d79f4d566483936bbdf016a50397cab61a78a07a15d01fb4",
            "3384a651ca21071b4dccb83214d1273b4675d68f05de43d2beff590ebd25b31f",
            "a44d62dcd8fede5ed993352570321125c6593f4f375ad169e807a4ad66630916",
        ),
        (
            "worker",
            "3d0f2e2ceeac1ff94b40ccb1d44ab6a79799f58df459c6d29e91109cea6a5b03",
            "52892e136f45346c57e2a050188565f0f37fdb902ef30f27f4a87c56a4b20fd7",
            "1bb5e9820698c5a1508ef27e06a7927fecd515f196e4836eb396cc3169630621",
        ),
        (
            "oracle",
            "195e658910613c87d017f395e1dfab7991f1fb61df80c058e6c7ae8479e76c46",
            "bad5c5d5e93814818ad67c59e92db815f3164f3228a8d869971d9e7839e12263",
            "8d35202ad10785da701d525f388303c7af56fbf16e6eccc59b29ca016e08c684",
        ),
        (
            "researcher",
            "1e3f159dedf7bab37732823d794b99daea25fa1a867d4552d1734cb464b74689",
            "ddc7a2bad37c71cb56149de6af4fdc2e06afb8719b6f9f5e2652d256b54e7d74",
            "16dad6cbaf0cbcc7436264e68b813d96e39588f1abc17721279f45a129e86718",
        ),
        (
            "planner",
            "c1abad69b7b100e4c416dcce080b3d7d483b7084c7d1e4a54cf7670f6f9e31b1",
            "2d7df7796f98bed95d8fadf7d59f0cd36aa48f96d94d3ffc3d53ab6aabf5384c",
            "160b622ab57751b7b9923b6a278874d834d973fc1fcc8d7c66f57a505dc65971",
        ),
        (
            "lukateric",
            "92a96b61f360e5d62c10fea07fd08f26adf333411ab355f2dbd6da5d1a903eb2",
            "7a4a13653d632cd9f851579b2ee7870ff2b4b2ed4054d3b29dcd7d176ae5fde7",
            "6c390cecd8b6e571b4638546527b2a13f47f5ab34600fbb24b79fdbb4d47fc22",
        ),
    ];

    #[test]
    fn starter_model_updates_preserve_prior_baseline() {
        // Authorized on 2026-10-04: these model pins changed from
        // minimax/MiniMax-M3 to openai/gpt-6.1-sol; no other bytes may drift.
        // `worker` now uses the current baseline below: reverting only
        // its model cannot restore the historical render after the prompt edit.
        let prior_rendered = [
            (
                "scout",
                "2197e0ff1d2d96bf49b4110f4689059996a460a394d75c91910b43a8fc45ea44",
            ),
            (
                "reviewer",
                "5882339496d8903bdda05942e2d309a647236941b08ecd28faace92f6fc45b15",
            ),
            (
                "researcher",
                "0727a9b59fef3acc119ae6685fe931f425277b99d5b91dfeeb693fe6cdf1c082",
            ),
        ];
        assert_eq!(STARTERS.len(), BASELINE.len());
        let mut affected = 0;
        for (starter, (name, prompt_sha, rendered_sha, pi_sha)) in
            STARTERS.iter().zip(BASELINE.iter())
        {
            assert_eq!(starter.name, *name);
            let agent = starter_agent(starter);
            assert_eq!(sha256_hex(agent.prompt.as_bytes()), *prompt_sha);
            assert_eq!(sha256_hex(agent.render_pi().as_bytes()), *pi_sha);
            if let Some((_, old_rendered_sha)) =
                prior_rendered.iter().find(|(old_name, _)| old_name == name)
            {
                affected += 1;
                assert_eq!(agent.model.as_deref(), Some("openai/gpt-6.1-sol"));
                let mut prior_agent = agent.clone();
                prior_agent.model = Some("minimax/MiniMax-M3".into());
                assert_eq!(
                    sha256_hex(prior_agent.render().as_bytes()),
                    *old_rendered_sha
                );
                assert_eq!(sha256_hex(prior_agent.prompt.as_bytes()), *prompt_sha);
                assert_eq!(sha256_hex(prior_agent.render_pi().as_bytes()), *pi_sha);
            } else {
                assert_eq!(sha256_hex(agent.render().as_bytes()), *rendered_sha);
            }
        }
        assert_eq!(affected, prior_rendered.len());
    }

    #[test]
    fn starter_registry_matches_baseline() {
        assert_eq!(STARTERS.len(), BASELINE.len());
        for (starter, (name, prompt_sha, rendered_sha, pi_sha)) in
            STARTERS.iter().zip(BASELINE.iter())
        {
            assert_eq!(starter.name, *name);
            let agent = starter_agent(starter);
            assert_eq!(sha256_hex(agent.prompt.as_bytes()), *prompt_sha);
            assert_eq!(sha256_hex(agent.render().as_bytes()), *rendered_sha);
            assert_eq!(sha256_hex(agent.render_pi().as_bytes()), *pi_sha);
        }
    }

    #[test]
    fn starter_registry_order_is_stable() {
        let names: Vec<&str> = STARTERS.iter().map(|s| s.name).collect();
        assert_eq!(
            names,
            vec![
                "scout",
                "reviewer",
                "worker",
                "oracle",
                "researcher",
                "planner",
                "lukateric",
            ]
        );
        // At most one primary starter is expected; if one is present
        // it must come last. The fixture used to pin `orchestrator`
        // as the single primary; after the orchestrator role was
        // retired, `lukateric` is the only tracked primary. The
        // assertion stays loose so a future fixture that drops the
        // primary entirely does not break this test.
        let primaries: Vec<&str> = STARTERS
            .iter()
            .filter(|s| starter_agent(s).mode == Mode::primary)
            .map(|s| s.name)
            .collect();
        assert!(
            primaries.len() <= 1,
            "at most one primary starter is allowed: {primaries:?}"
        );
        if let Some(primary_name) = primaries.first() {
            assert_eq!(*primary_name, "lukateric");
            assert_eq!(*primary_name, *names.last().expect("non-empty"));
        }
    }
}
