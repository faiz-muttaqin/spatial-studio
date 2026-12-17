import {Server} from '@tus/server'
import {FileStore} from '@tus/file-store'
const server = new Server({path:'/api/tus',datastore:new FileStore({directory:'/work/next-data/tus'}),maxSize:300*1024*1024,relativeLocation:true})
async function handle(req){if(req.headers.get('authorization')!=='Bearer lab-only-token')return new Response(null,{status:401});return server.handleWeb(req)}
export {handle as POST,handle as PATCH,handle as HEAD,handle as OPTIONS,handle as DELETE}
