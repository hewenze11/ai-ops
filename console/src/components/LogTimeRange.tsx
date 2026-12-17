import { CalendarRange } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { field } from "@/components/ConsoleShell";
export function LogTimeRange({
  label,
  from,
  to,
  onFrom,
  onTo,
}: {
  label: string;
  from: string;
  to: string;
  onFrom: (v: string) => void;
  onTo: (v: string) => void;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          size="sm"
          variant="outline"
          className="h-8 px-2.5 text-xs"
          aria-label={`${label}时间范围`}
        >
          <CalendarRange className="size-3.5" />
          {from || to ? `${from.replace("T", " ")} — ${to.replace("T", " ")}` : "时间范围"}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80">
        <div className="grid gap-3">
          <p className="text-sm font-medium">{label}时间范围</p>
          <label className="grid gap-1 text-xs">
            开始时间
            <input
              aria-label={`${label}开始时间`}
              type="datetime-local"
              className={field}
              value={from}
              onChange={(e) => onFrom(e.target.value)}
            />
          </label>
          <label className="grid gap-1 text-xs">
            结束时间
            <input
              aria-label={`${label}结束时间`}
              type="datetime-local"
              className={field}
              value={to}
              onChange={(e) => onTo(e.target.value)}
            />
          </label>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              onFrom("");
              onTo("");
            }}
          >
            清除范围
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
