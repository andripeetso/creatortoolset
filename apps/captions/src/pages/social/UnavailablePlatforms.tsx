import { unavailableDestinations } from "@contracts/social";

export function UnavailablePlatforms() {
  return (
    <div className="space-y-1.5 text-xs text-muted-foreground">
      <p>Unavailable for publishing</p>
      <div className="flex flex-wrap gap-1.5">
        {unavailableDestinations.map((name) => (
          <button
            key={name}
            type="button"
            disabled
            aria-label={name + " · Unavailable"}
            className="cursor-not-allowed rounded-md border bg-muted/40 px-2 py-1"
          >
            {name}
          </button>
        ))}
      </div>
    </div>
  );
}
