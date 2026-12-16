import fs from 'node:fs'
export async function GET(){return Response.json({rss:process.memoryUsage().rss,peakRss:process.resourceUsage().maxRSS*1024,cgroupPeak:Number(fs.readFileSync('/sys/fs/cgroup/memory.peak','utf8'))})}
