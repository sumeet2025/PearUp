// Start a private HyperDHT testnet on this machine and print the bootstrap
// address to pass to the app:  npm start -- --bootstrap 127.0.0.1:<port>
// Useful to test two local instances without the public DHT / internet.
import createTestnet from 'hyperdht/testnet.js'

const port = Number(process.argv[2] || 49736)
const testnet = await createTestnet(3, { port })
const bs = testnet.bootstrap.map((b) => `${b.host}:${b.port}`).join(',')
console.log(`Local HyperDHT testnet running. Bootstrap: ${bs}`)
console.log(`  npm start -- --bootstrap ${bs}`)
console.log(`  npm run start:2 -- --bootstrap ${bs}`)
console.log('Ctrl+C to stop.')
process.on('SIGINT', async () => { await testnet.destroy(); process.exit(0) })
