# Runtime contract

The runtime compatibility contract is Linux x64, exact Node 24.22.3 and 26.14.0, and filesystem type 0xef53 (ext family). The engine rejects other tuples. Extending compatibility requires new evidence. Matching this environment is a prerequisite; qualification of a source distribution also requires successful CI receipts for its exact source and package bytes.

The filesystem port supports serial asynchronous open/readFile, handle write/sync/close, rename and unlink. Setup additionally supports mkdir. It is scoped to an owned experiment root. Direct native I/O, external writers, scenario subprocesses, concurrent instrumented I/O, power loss and hardware durability are outside the v0 model.

Scenario code is trusted. This is not a hostile-code sandbox. Each lifecycle phase and named check gets a fresh supervised worker; RUN memory is not recovery state. Recovery observes actual post-fault files. A real effect and acknowledged evidence are required before a fault is confirmed.

The evidence recorder commits the final manifest once. Cancellation before that commit prevents a success receipt; a signal arriving after the commit belongs to an already completed operation. Incomplete or invalid campaigns never count as successful experiments.

Strict replay checks the exact recorded environment, including kernel and filesystem. A fixed runner label does not freeze its image. Run example replays in the same job as their originals.

Run source build, tests and distribution qualification in Linux GitHub Actions on both exact Node patches. The packed-consumer gate requires strace and its network-observation negative control. strace belongs to that verification environment; the SDK and CLI use the installed package. See the [source-check instructions](../README.md#development).

Dependency installation may access the public npm registry. Examples use nonsecret local fixtures through the explicit filesystem seam. Runtime qualification is distinct from installation success.
