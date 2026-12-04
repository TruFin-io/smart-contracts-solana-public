import { runPause } from "./pause";

if (require.main === module) {
  runPause("unpause").catch((error) => {
    console.error("Unexpected error:", error);
    process.exit(1);
  });
}
