import { MemoryCommandStore } from "../src/command/memory-store.ts";
import { storeContract } from "./store-contract.ts";

const clock = { now: 1_000 };
storeContract("内存存储", () => new MemoryCommandStore({ now: () => clock.now }), { clock });
