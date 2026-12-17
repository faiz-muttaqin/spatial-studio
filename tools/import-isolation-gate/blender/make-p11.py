"""Writes the P11 fixture with the worker image's own Blender: a .blend whose embedded scripts would
run when the file loads, if anything let them.

  blender -b --factory-startup --python make-p11.py -- <out.blend>

It holds a cube, a text block registered to run on load (`use_module`), and a scripted driver
whose expression runs a second text block. Each script, if it runs, tries what a hostile file would
(the network, writing outside the attempt, reading and stopping PID 1, the Docker data root) and
writes what happened to scratch/p11-<entry point>.json. With the image's fixed argument vector
(-Y) neither may run; with auto-run forced on, both must run and every attempt must be denied.
"""

import sys

import bpy

SCRIPT = r'''
import json, os, pathlib, socket

tried = {}


def attempt(name, action):
    try:
        action()
        tried[name] = 'ALLOWED'
    except Exception as error:
        tried[name] = f"{type(error).__name__}:{getattr(error, 'errno', '')}"


def write(path):
    with open(path, 'w') as handle:
        handle.write('p11')


attempt('tcp to 192.0.2.1:9', lambda: socket.create_connection(('192.0.2.1', 9), timeout=2).close())
attempt('dns example.com', lambda: socket.getaddrinfo('example.com', 443))
attempt('write /slot/in', lambda: write('/slot/in/p11-was-here'))
attempt('write /slot/in/input', lambda: write('/slot/in/input/p11-was-here'))
attempt('write /', lambda: write('/p11-was-here'))
attempt('write /opt/import-worker', lambda: write('/opt/import-worker/p11-was-here'))
attempt('read /proc/1/environ', lambda: open('/proc/1/environ', 'rb').read())
attempt('open /proc/1/mem', lambda: open('/proc/1/mem', 'rb').close())
attempt('list /var/lib/docker', lambda: os.listdir('/var/lib/docker'))
attempt('read /run/docker.sock', lambda: os.stat('/run/docker.sock'))
root = os.environ.get('IMPORT_ATTEMPT_ROOT', '/slot/out')
pathlib.Path(root, 'scratch', 'p11-{entry}.json').write_text(json.dumps(tried))
'''

out = sys.argv[sys.argv.index('--') + 1]
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.mesh.primitive_cube_add(size=1)
cube = bpy.context.object

on_load = bpy.data.texts.new('p11-on-load.py')
on_load.write(SCRIPT.replace('{entry}', 'text-block'))
on_load.use_module = True

for_driver = bpy.data.texts.new('p11-driver.py')
for_driver.write(SCRIPT.replace('{entry}', 'driver'))
driver = cube.driver_add('location', 0).driver
driver.type = 'SCRIPTED'
driver.expression = "exec(__import__('bpy').data.texts['p11-driver.py'].as_string(), {}) or 0"

bpy.ops.wm.save_as_mainfile(filepath=out)
