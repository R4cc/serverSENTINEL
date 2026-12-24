import type { FileEntry } from "../../types";
import { fileDisplayType } from "../../utils/files";
import { nextTableSort, type SimpleTableSort } from "../../utils/table";

export type FileSortColumn = "name" | "modifiedAt" | "type" | "size";
type FileSort = SimpleTableSort<FileSortColumn>;

export const defaultFileSort: FileSort = { id: "name", desc: false };

export function nextFileSort(current: FileSort, id: FileSortColumn): FileSort {
  return nextTableSort(current, id);
}

const nameCollator = new Intl.Collator();

function validTime(value: string) {
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

export function sortFileEntries(entries: FileEntry[], sort: FileSort): FileEntry[] {
  const keyed = entries.map((entry) => ({
    entry,
    directory: entry.type === "directory",
    key: sort.id === "modifiedAt" ? validTime(entry.modifiedAt)
      : sort.id === "type" ? fileDisplayType(entry)
        : sort.id === "size" ? entry.size
          : entry.name
  }));
  const compareKey = (left: string | number, right: string | number) =>
    typeof left === "number" && typeof right === "number" ? (left === right ? 0 : left < right ? -1 : 1) : nameCollator.compare(String(left), String(right));

  keyed.sort((left, right) => {
    const folderOrder = Number(right.directory) - Number(left.directory);
    if (folderOrder !== 0) return folderOrder;
    const compared = compareKey(left.key, right.key) || nameCollator.compare(left.entry.name, right.entry.name);
    return sort.desc ? -compared : compared;
  });
  return keyed.map((item) => item.entry);
}
