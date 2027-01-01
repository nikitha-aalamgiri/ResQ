/**
 * Demo logins and demo tools are OFF unless ENABLE_DEMO_AUTH is exactly "true".
 * Never switch this on for a site that real people use: the demo tokens are in the
 * public source code, and one of them is an admin.
 */
export const demoEnabled = () => process.env.ENABLE_DEMO_AUTH === 'true';
