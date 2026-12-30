# Test and staging threat checks

Use an isolated clean checkout of the exact release commit. Run these steps for each target, independently of WCAG testing.

1. Configure a trusted project command once with `node <CLI> config set threatTest "npm run --silent security:release"` or a project equivalent. Review its implementation and dependencies before running it. Mint supplies the gate, not a universal scanner.
2. The command must refresh current [CISA Known Exploited Vulnerabilities](https://www.cisa.gov/known-exploited-vulnerabilities-catalog), relevant vendor bulletins and ecosystem advisories (for example the [GitHub Advisory Database](https://github.com/advisories)). Match the candidate's actual runtime, locked direct and transitive dependencies, platform and images. Use supported dependency and configuration checks. Run local defensive regression tests for applicable risks, including relevant [OWASP categories](https://owasp.org/Top10/). Do not target a deployed service.
3. Keep dated source links, versions, applicable advisory IDs, test names and results in the project's CI evidence. Fail on incomplete coverage, unavailable feeds, skipped required checks or unresolved applicable threats. Do not mark an unavailable source as passed. Emit one JSON object on stdout with the fields below. Exit nonzero on failure.
4. Run `node <CLI> threat-check test --version <version>` or substitute `staging`. Before promotion run the same command with `--verify` in that checkout. Re-run after changes and before each release. Confirm the deployment artifact corresponds to that commit. H7 verifies the local result for the requested environment, version, command and Git HEAD and still requires human confirmation. The recorded check expires after 24 hours. A failed rerun invalidates the previous result for that environment.

| Field | Required value |
| --- | --- |
| checkedAt | ISO 8601 UTC timestamp of the oldest source refresh for this run |
| vendor, kev, dependencies, regression | Each must be the string `pass` |
| tests | Positive integer count of defensive tests executed |
| unresolved | Integer zero |

Run the same command in CI before any deployment outside the MCP hook. The local record is a summary from a trusted command, not a signed attestation. It cannot certify the command's coverage or independently verify a remote artifact. Keep the executable under review and never put credentials in the command string.
