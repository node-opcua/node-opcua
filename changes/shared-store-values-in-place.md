address-space-store: with the shared store (experimental), a front thread asks the engine for a value that it
cannot read in place, and a text that was never written whole reads as `BadResourceUnavailable`. (#2053)
