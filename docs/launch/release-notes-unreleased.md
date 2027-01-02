# Unreleased

## Breaking changes

- Custom persistent storage adapters must implement a stable, store-keyed `fingerprint` to save new `analysis.run` requests, including requests without a question. [Storage adapter contract](../03-architecture.md)
