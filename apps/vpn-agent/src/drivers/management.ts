import { createConnection } from "node:net";

function command(path: string, request: string, isComplete: (line: string) => boolean) {
  return new Promise<string[]>((resolve, reject) => {
    const socket = createConnection({ path });
    const lines: string[] = [];
    let pending = "";
    let size = 0;
    const timer = setTimeout(fail, 3000);

    function close() {
      clearTimeout(timer);
      socket.destroy();
    }

    function fail() {
      close();
      reject(new Error("OpenVPN management command failed"));
    }

    socket.setEncoding("utf8");
    socket.once("connect", () => socket.write(`${request}\n`));
    socket.once("error", fail);
    socket.once("close", fail);
    socket.on("data", (chunk: string) => {
      size += Buffer.byteLength(chunk);
      if (size > 4 * 1024 * 1024) return fail();
      const received = (pending + chunk).split("\n");
      pending = received.pop() ?? "";
      for (const raw of received) {
        const line = raw.replace(/\r$/, "");
        if (line.startsWith(">")) continue;
        if (isComplete(line)) {
          close();
          resolve([...lines, line]);
          return;
        }
        if (line.startsWith("ERROR:")) return fail();
        lines.push(line);
      }
    });
  });
}

export function createManagementClient(path: string) {
  return {
    async status() {
      const lines = await command(path, "status 3", (line) => line === "END");
      const rows = lines.map((line) => line.split("\t"));
      const header = rows.find(([kind, section]) => kind === "HEADER" && section === "CLIENT_LIST");
      const nameColumn = (header?.indexOf("Common Name") ?? -1) - 1;
      const timeColumn = (header?.indexOf("Connected Since (time_t)") ?? -1) - 1;
      if (nameColumn < 1 || timeColumn < 1) throw new Error("Invalid OpenVPN status");
      const clients = new Map<string, number>();
      for (const row of rows) {
        if (row[0] !== "CLIENT_LIST") continue;
        const name = row[nameColumn];
        const time = Number(row[timeColumn]);
        if (!name || !Number.isInteger(time) || time <= 0 || time > 8.64e12) {
          throw new Error("Invalid OpenVPN client status");
        }
        clients.set(name, Math.max(time, clients.get(name) ?? 0));
      }
      return clients;
    },
    async kill(commonName: string) {
      const escaped = commonName.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
      await command(
        path,
        `kill "${escaped}"`,
        (line) =>
          line.startsWith("SUCCESS:") || line === `ERROR: common name '${commonName}' not found`,
      );
    },
  };
}
