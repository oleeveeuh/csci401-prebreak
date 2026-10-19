/**
 * write_research_packet: a Specialist's only write capability.
 *
 * Validates the packet (shape plus status/value invariants via
 * parseResearchPacket) and pins the destination under the workspace's
 * research/ area — research/packets/<fileName>. No relative path, traversal
 * segment, or existing file can be written: file names must be single safe
 * segments and creation is no-clobber ('wx'). This is what makes the
 * Specialist's writes task-scoped by construction instead of by convention.
 */
import { z } from 'zod';
import type { TypedTool } from '../harness/types.js';
import { parseResearchPacket } from '../schemas/research-packet.js';
import { SafeFileName, writeAreaJsonNoOverwrite } from './workspace-files.js';

/** The literal destination area, relative to the workspace root. */
const PACKET_AREA = ['research', 'packets'] as const;

const Input = z.strictObject({
  /** One safe filename segment; the writer pins everything around it. */
  fileName: SafeFileName,
  /** The Research Packet, validated before anything is written. */
  packet: z.unknown(),
});

const Output = z.strictObject({
  /** Workspace-relative path of the written packet. */
  path: z.string().min(1),
  packetId: z.string().min(1),
});

/** Build the tool bound to one workspace root. Register per run. */
export function makeResearchPacketWriter(workspaceRoot: string): TypedTool {
  return {
    name: 'write_research_packet',
    description:
      'Write one schema-validated Research Packet into the task workspace under ' +
      'research/packets/. fileName must be a single safe filename segment; existing ' +
      'files are never overwritten. Returns { path, packetId }.',
    mutability: 'task-scoped-write',
    inputSchema: Input,
    outputSchema: Output,
    async execute(raw) {
      const input = Input.parse(raw);
      // Full validation (shape + semantic invariants) before touching disk.
      const packet = parseResearchPacket(input.packet);
      const written = writeAreaJsonNoOverwrite(workspaceRoot, PACKET_AREA, input.fileName, packet);
      return Output.parse({ path: written.path, packetId: packet.packetId });
    },
  };
}
