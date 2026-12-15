import { runDepositAccountsSeed } from './seed-deposit-accounts';

runDepositAccountsSeed().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
