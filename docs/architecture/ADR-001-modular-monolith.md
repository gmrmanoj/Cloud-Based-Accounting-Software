# ADR-001: Integrated modular-monolith baseline

- Status: Accepted, Architecture Baseline v1
- Date: 2026-08-09

The platform is one TypeScript-first monorepo, initially deployed as one modular-monolith API backed by PostgreSQL. Common owns shared platform capabilities; Practice and Accounting are bounded domains with their own migrations and public interfaces. Cross-domain coordination uses public application interfaces or versioned outbox events. This is a reversible deployment choice: module contracts and opaque IDs remain stable if services are later extracted.

No hosting vendor, ORM, mobile framework, or UI framework is selected on Day 1. This avoids irreversible choices before implementation work requires them.

