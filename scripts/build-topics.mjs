import { buildTopicsIndexOpenAI, TOPICS_FILE, SESSIONS_DIR } from '../server.mjs';

const force = process.argv.includes('--force');

async function main() {
  const out = await buildTopicsIndexOpenAI({ force });
  // eslint-disable-next-line no-console
  console.log(`Wrote topics index: ${TOPICS_FILE}`);
  // eslint-disable-next-line no-console
  console.log(`Sessions dir: ${SESSIONS_DIR}`);
  // eslint-disable-next-line no-console
  console.log(`Backend: ${out.backend} (${out.model})`);
  // eslint-disable-next-line no-console
  console.log(
    `Days: ${out.counts.days}, Topics: ${out.counts.topics}, Sessions: ${out.counts.sessions}, ` +
      `Processed: ${out.counts.processedFiles}, Skipped: ${out.counts.skippedFiles}, Errors: ${out.counts.errorFiles}`
  );
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
