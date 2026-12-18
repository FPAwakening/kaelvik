use crate::error::CoreError;
use crate::netproxy::{Proxy, Rules};
use crate::shell;

use super::Server;

impl Server {
    /// Where commands may connect right now.
    pub(super) fn network_rules(&self) -> Rules {
        let mut rules = self.policy.network.clone();
        if !self.policy.signed {
            rules.allow.extend(self.extra_hosts.iter().cloned());
            rules.allow.extend(self.live_hosts.iter().cloned());
        }
        rules
    }

    /// Whether browser pages of one class face no network rules at all right
    /// now. A signed bundle decides per dimension — pinned either way, or left
    /// to the person — while anything unsigned leaves both to the person.
    pub(super) fn browser_network_open(&self, human: bool) -> bool {
        use crate::bundle::BrowserRule;
        let rule = if self.policy.signed {
            let dimension = self.policy.browser_network;
            if human {
                dimension.human
            } else {
                dimension.agent
            }
        } else {
            BrowserRule::Member
        };
        match rule {
            BrowserRule::Enforced => false,
            BrowserRule::Open => true,
            BrowserRule::Member => {
                let choice = self.browser_open;
                if human {
                    choice.human
                } else {
                    choice.agent
                }
            }
        }
    }

    /// The address of a proxy the network itself requires, if there is one:
    /// what confined child processes get as their upstream.
    pub(super) fn proxy_upstream(&self) -> Option<String> {
        ["HTTPS_PROXY", "https_proxy", "KAELVIK_HTTPS_PROXY"]
            .iter()
            .find_map(|name| std::env::var(name).ok())
            .map(|address| {
                address
                    .trim_start_matches("http://")
                    .trim_end_matches('/')
                    .to_owned()
            })
            .filter(|address| !address.is_empty() && !address.contains("://"))
    }

    /// The proxy's address, or `None` when destinations are unrestricted. When
    /// destinations are restricted a missing proxy is an error: running the
    /// command without one would either open a direct route or silently break
    /// the enforced posture.
    pub(super) fn proxy_for_commands(&mut self) -> Result<Option<std::net::SocketAddr>, CoreError> {
        let rules = self.network_rules();
        if rules.open {
            return Ok(None);
        }
        if self.net.is_none() {
            let upstream = self.proxy_upstream();
            match Proxy::start(rules.clone(), upstream) {
                Ok(proxy) => self.net = Some(proxy),
                Err(error) => {
                    return Err(CoreError::NetworkUnavailable(format!(
                        "network destinations are restricted but the allowlist proxy could not start: {error}"
                    )));
                }
            }
        }
        let Some(proxy) = self.net.as_ref() else {
            return Err(CoreError::NetworkUnavailable(
                "network destinations are restricted but the allowlist proxy is absent".into(),
            ));
        };
        proxy.set_rules(rules);
        Ok(Some(proxy.addr))
    }

    /// Records everything the proxy saw since the last drain as traffic
    /// outside commands: browser pages and MCP servers share the proxy, and
    /// whatever accrued while no command was running belongs to them, never
    /// to the next command that happens to drain first.
    pub(super) fn drain_outside_traffic(&mut self) {
        for attempt in self.net.as_ref().map(Proxy::drain).unwrap_or_default() {
            self.audit.record(
                "network_rule",
                &attempt.target,
                if attempt.allowed { "allowed" } else { "denied" },
                "traffic outside commands through the allowlist proxy",
            );
        }
    }

    /// Pushes the network rules as they are now into every live proxy: the
    /// shared one and each narrowed MCP server's own. Called wherever the rules
    /// can change, since browser pages and long-lived servers keep asking the
    /// proxy long after the command that started it has finished.
    pub(super) fn refresh_network_proxies(&mut self) {
        let rules = self.network_rules();
        if let Some(proxy) = self.net.as_ref() {
            proxy.set_rules(rules.clone());
        }
        for server in self.mcp.values() {
            if let Some((proxy, allow)) = server.proxy.as_ref() {
                proxy.set_rules(Rules {
                    open: false,
                    allow: allow.clone(),
                    extra: Some(Box::new(rules.clone())),
                });
            }
        }
    }

    /// How far the network rules hold on this machine: "open" when nothing is
    /// restricted, "enforced" when a command has no other way out, and
    /// "advisory" when a program that ignores the proxy is not stopped.
    pub(super) fn network_state(&self) -> &'static str {
        if self.network_rules().open {
            "open"
        } else if shell::network_enforced() {
            "enforced"
        } else {
            "advisory"
        }
    }
}
