#!/usr/bin/env node
import { main } from '../src/cli.js';
import { LaneError } from '../src/util.js';

main(process.argv.slice(2)).then(
  (code) => process.exit(typeof code === 'number' ? code : 0),
  (err) => {
    if (err instanceof LaneError) {
      console.error(`agentlanes: ${err.message}`);
      process.exit(1);
    }
    console.error(err);
    process.exit(2);
  },
);
