import { createSeedPrismaClient } from './create-seed-prisma-client';
import { type SeedAdminInput, seedAdminUser } from './seed-admins';

/**
 * Creates (or refreshes) only "Admin 3". Other admins are not touched.
 * Safe to run again: an existing user with this phone is set back to an
 * active ADMIN with this name and password.
 */
export const ADMIN_3: SeedAdminInput = {
  phoneNumber: '0983299318',
  password: '12345678',
  fullName: 'Admin 3',
};

async function runAdmin3Seed() {
  const prisma = createSeedPrismaClient();
  try {
    const { user, created } = await seedAdminUser(prisma, ADMIN_3);
    console.log(
      `Admin 3 ${created ? 'created' : 'updated'} phone=${ADMIN_3.phoneNumber} storedAs=${user.phoneNumber} id=${user.id} role=${user.role}`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

runAdmin3Seed().catch((error) => {
  console.error('Admin 3 seed failed:', error);
  process.exitCode = 1;
});
