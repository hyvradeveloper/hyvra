# Screening data

- `sdn-evm.json`: snapshot of the EVM-form digital currency addresses on the OFAC SDN list (source: https://www.treasury.gov/ofac/downloads/sdn.xml,
  which redirects to OFAC's own list service). Used when the table is empty at boot so screening never runs empty.
  Regenerate: `cd app && bun scripts/refresh-sanctions-snapshot.ts`. The worker also refreshes the table every 24 h.
- `exploit.json`: manually curated exploit addresses, starts empty. To add one: append the lowercase `0x...` address to
  `addresses`, commit, deploy. Screening merges it with the SDN set.
