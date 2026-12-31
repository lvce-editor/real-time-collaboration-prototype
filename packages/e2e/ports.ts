// Another checkout can run its tests at the same time with TEST_PORT=3100.
export const port = Number(process.env.TEST_PORT ?? 3000)
export const devPort = port + 1
