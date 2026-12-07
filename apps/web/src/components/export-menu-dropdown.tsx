import { CheckIcon, ClipboardCopyIcon, DownloadIcon, FileJsonIcon, SheetIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { downloadRows, type ExportMenuProps, toMarkdown } from "@/lib/table-export";
import { track, usePage } from "@/lib/analytics";
import { useCopy } from "@/lib/use-copy";

/** The Export menu itself, loaded on demand by `ExportMenu`. */
export default function ExportMenuDropdown<TData>({ name, rows, columns }: ExportMenuProps<TData>) {
  const page = usePage();
  const { copied, copy } = useCopy(() => toMarkdown(rows(), columns));

  // Records the export, then does it.
  const exported = (format: string, run: () => unknown) => () => {
    track("table_exported", { format, page: page() });
    void run();
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="ghost" className="text-muted-foreground">
          {copied ? <CheckIcon aria-hidden /> : <DownloadIcon aria-hidden />}
          {copied ? "Copied" : "Export"}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem
          onSelect={exported("csv", () => downloadRows("csv", name, rows(), columns))}
        >
          <SheetIcon aria-hidden />
          Download CSV
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={exported("json", () => downloadRows("json", name, rows(), columns))}
        >
          <FileJsonIcon aria-hidden />
          Download JSON
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={exported("markdown", copy)}>
          <ClipboardCopyIcon aria-hidden />
          Copy as Markdown
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
