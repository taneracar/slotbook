declare module "dynalite" {
  import type { Server } from "node:http";
  interface Options {
    createTableMs?: number;
    deleteTableMs?: number;
    updateTableMs?: number;
    path?: string;
  }
  export default function dynalite(options?: Options): Server;
}
