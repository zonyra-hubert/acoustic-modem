/** Where received files go: straight to disk where the browser allows it, else private browser storage, else memory. */
import { type FileInfo, type Sink, TransferError, uniqueName, type Writer } from './transfer.ts';

export interface Saved extends FileInfo {
  /** Set when the file still has to be saved out of the browser. */
  url?: string;
}

export interface Storage extends Sink {
  /** Call after every file is complete. */
  finish(): Promise<Saved[]>;
  /** Frees everything the browser held. */
  discard(): Promise<void>;
}

const MEMORY_LIMIT = 512 * 1024 * 1024;
const FOLDER = 'earshot';
const STALE_MS = 24 * 60 * 60 * 1000;

// Not in every version of the DOM typings.
interface Pickers {
  showSaveFilePicker?: (options: { suggestedName: string }) => Promise<FileSystemFileHandle>;
  showDirectoryPicker?: (options: { mode: 'readwrite' }) => Promise<FileSystemDirectoryHandle>;
}

export const formatBytes = (bytes: number): string => {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let unit = 0;
  while (bytes >= 1000 && unit < units.length - 1) {
    bytes /= 1000;
    unit++;
  }
  return `${unit === 0 ? bytes : bytes.toFixed(bytes < 10 ? 1 : 0)} ${units[unit]}`;
};

async function handleWriter(handle: FileSystemFileHandle): Promise<Writer> {
  const stream = await handle.createWritable();
  return {
    write: (data) => stream.write(data),
    close: () => stream.close(),
    abort: () => stream.abort(),
  };
}

async function exists(folder: FileSystemDirectoryHandle, name: string): Promise<boolean> {
  try {
    await folder.getFileHandle(name);
    return true;
  } catch (error) {
    // A folder of that name is taken as well.
    return !(error instanceof DOMException && error.name === 'NotFoundError');
  }
}

/** Never overwrites what is already in the folder. */
async function folderStorage(folder: FileSystemDirectoryHandle, files: FileInfo[]): Promise<Storage> {
  const names: string[] = [];
  return {
    async open(index) {
      const taken = new Set(names.map((n) => n.toLowerCase()));
      let name = uniqueName(files[index]!.name, taken);
      while (await exists(folder, name)) {
        taken.add(name.toLowerCase());
        name = uniqueName(files[index]!.name, taken);
      }
      names[index] = name;
      return handleWriter(await folder.getFileHandle(name, { create: true }));
    },
    finish: async () => files.map((file, i) => ({ ...file, name: names[i]! })),
    discard: async () => {},
  };
}

function singleStorage(handle: FileSystemFileHandle, file: FileInfo): Storage {
  return {
    open: () => handleWriter(handle),
    finish: async () => [{ ...file, name: handle.name }],
    discard: async () => {},
  };
}

/** Storage private to this site. Files are streamed to disk here, then handed over as downloads. */
async function privateStorage(files: FileInfo[], total: number): Promise<Storage | null> {
  if (!navigator.storage?.getDirectory || !('createWritable' in FileSystemFileHandle.prototype)) return null;
  let root: FileSystemDirectoryHandle;
  try {
    root = await (await navigator.storage.getDirectory()).getDirectoryHandle(FOLDER, { create: true });
  } catch {
    return null; // Private windows often refuse.
  }
  for await (const name of (root as unknown as { keys(): AsyncIterable<string> }).keys()) {
    // Leftovers of a page that closed mid-transfer. Recent ones may belong to another tab.
    if (Date.now() - Number(name.split('-')[0]) > STALE_MS) await root.removeEntry(name, { recursive: true }).catch(() => {});
  }
  const { quota = Infinity, usage = 0 } = (await navigator.storage.estimate?.()) ?? {};
  if (total > quota - usage) {
    throw new TransferError(`These files need ${formatBytes(total)}, but this browser can only store ${formatBytes(Math.max(0, quota - usage))} here.`);
  }
  const session = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const folder = await root.getDirectoryHandle(session, { create: true });
  const urls: string[] = [];
  return {
    open: async (index) => handleWriter(await folder.getFileHandle(String(index), { create: true })),
    finish: () => Promise.all(files.map(async (file, i) => {
      const url = URL.createObjectURL(await (await folder.getFileHandle(String(i))).getFile());
      urls.push(url);
      return { ...file, url };
    })),
    async discard() {
      urls.forEach((url) => URL.revokeObjectURL(url));
      await root.removeEntry(session, { recursive: true }).catch(() => {});
    },
  };
}

function memoryStorage(files: FileInfo[], total: number): Storage {
  if (total > MEMORY_LIMIT) {
    throw new TransferError(`This browser has to hold files in memory, so it accepts up to ${formatBytes(MEMORY_LIMIT)}. Receive on desktop Chrome or Edge instead.`);
  }
  const parts: ArrayBuffer[][] = files.map(() => []);
  const urls: string[] = [];
  return {
    open: async (index) => ({
      write: async (data) => void parts[index]!.push(data),
      close: async () => {},
      abort: async () => void (parts[index] = []),
    }),
    finish: async () => files.map((file, i) => {
      const url = URL.createObjectURL(new Blob(parts[i]));
      parts[i] = [];
      urls.push(url);
      return { ...file, url };
    }),
    discard: async () => urls.forEach((url) => URL.revokeObjectURL(url)),
  };
}

/** Call directly from a click: the pickers need one. Null when the person closed the picker. */
export async function chooseStorage(files: FileInfo[]): Promise<Storage | null> {
  const { showSaveFilePicker, showDirectoryPicker } = window as unknown as Pickers;
  try {
    if (files.length === 1 && showSaveFilePicker) {
      return singleStorage(await showSaveFilePicker.call(window, { suggestedName: files[0]!.name }), files[0]!);
    }
    if (files.length > 1 && showDirectoryPicker) {
      return await folderStorage(await showDirectoryPicker.call(window, { mode: 'readwrite' }), files);
    }
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return null;
    // Some browsers have the picker and forbid it. Fall through.
  }
  const total = files.reduce((n, f) => n + f.size, 0);
  return (await privateStorage(files, total)) ?? memoryStorage(files, total);
}
