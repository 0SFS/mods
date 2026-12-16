# 0SFS Mods

This package loads mod manifests and dependencies, runs sandboxed WebAssembly modules and provides the Mods tab. Its public TypeScript exports are listed in [package.json](package.json).

## Current

[WASM flight module interface](docs/wasm-interface.html) defines the ordered property arrays, tunable parameters, gear requests, diagnostics and runner limits. See the [documentation index](docs/README.md) for the host integration.

Run the package tests from the linked [Fly checkout](https://github.com/0SFS/fly).

```sh
npm test -- mods/tests wasmRunner wasmModRuntime modHealth
```

## Community

- [Contributing](https://github.com/0SFS/.github/blob/main/CONTRIBUTING.md)
- [License](LICENSE)
- [Security](https://github.com/0SFS/.github/blob/main/SECURITY.md)
