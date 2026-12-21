import { open, readFile, realpath } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

const contains = (parent, child) => parent === child || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
const overlap = (left, right) => contains(left, right) || contains(right, left);
const unescapeMountPath = path => path.replace(/\\(040|011|012|134)/gu, (_, octal) => String.fromCharCode(parseInt(octal, 8)));

async function directoryIdentity(path) {
  const canonical = await realpath(path);
  const handle = await open(canonical, 'r');
  try {
    const info = await handle.stat({ bigint: true });
    const fdinfo = await readFile(`/proc/self/fdinfo/${handle.fd}`, 'utf8');
    const mountID = /^mnt_id:\s*([0-9]+)$/mu.exec(fdinfo)?.[1];
    if (!info.isDirectory() || !mountID) throw new Error('Directory mount unavailable');
    return { canonical, mountID, dev: info.dev, ino: info.ino };
  } finally { await handle.close(); }
}

// Linux exposes bind aliases as different mountpoints on the same device,
// with roots relative to that filesystem. Include mounts inside each tree.
export function backingOverlap(mountinfo, work, protectedRoots) {
  const mounts = mountinfo.trimEnd().split('\n').map(line => {
    const [id, , device, root, point] = line.split(' ', 5);
    if (!/^\d+$/u.test(id) || !/^\d+:\d+$/u.test(device) || !root || !point?.startsWith('/')) {
      throw new Error('Invalid mountinfo');
    }
    return { id, device, root: unescapeMountPath(root), point: unescapeMountPath(point) };
  });
  function scopes({ canonical, mountID }) {
    const mount = mounts.find(entry => entry.id === mountID);
    if (!mount?.root.startsWith('/') || !contains(mount.point, canonical)) throw new Error('Directory mount unavailable');
    const scope = { device: mount.device, root: join(mount.root, relative(mount.point, canonical)) };
    const nested = mounts.filter(entry => entry.point !== canonical && contains(canonical, entry.point));
    // Namespace handles can appear in mountinfo but are not filesystem paths.
    if (nested.some(entry => !entry.root.startsWith('/'))) throw new Error('Nested mount path unavailable');
    return [scope, ...nested];
  }
  const workScopes = scopes(work);
  return protectedRoots.some(directory => scopes(directory).some(target =>
    workScopes.some(source => source.device === target.device && overlap(source.root, target.root))));
}

export async function workCleanupBlockReason(workRoot, sessionsRoot, stateRoot) {
  try {
    const [work, ...protectedRoots] = await Promise.all([workRoot, sessionsRoot, stateRoot].map(directoryIdentity));
    if (protectedRoots.some(dir => overlap(work.canonical, dir.canonical) || (work.dev === dir.dev && work.ino === dir.ino))) {
      return 'storage_overlap';
    }
    const mountinfo = await readFile('/proc/self/mountinfo', 'utf8');
    return backingOverlap(mountinfo, work, protectedRoots) ? 'storage_overlap' : null;
  } catch {
    // Missing or unparseable mount evidence must not enable filesystem deletion.
    return 'storage_identity_unavailable';
  }
}
