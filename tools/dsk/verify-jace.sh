#!/bin/sh
# Headless jace verification of the tfxt mode-5 test DSK.
# Feeds terminal commands on a paced pipe; full transcript -> jace-run.log.
set -e
cd /Users/brobert/Documents/code/personal/jace
DSK=/tmp/tfxt-dsk-test/test-m5.po
LOG=/tmp/tfxt-dsk-test/jace-run.log
rm -f "$LOG"
{
  sleep 25                          # maven + jace startup
  echo "insertdisk d1 $DSK 7"
  sleep 2
  echo "reset"
  sleep 4                           # boot + watchdog banner confirmation
  echo "run 2000000"                # boot + load + delay + flips (~2 s)
  sleep 8
  echo "mem 200 220"                # header at $0200 (magic/mode/frameCount/flags)
  sleep 1
  echo "mem 2000 200F"              # frame A main (expect $55)
  sleep 1
  echo "memaux 2000 200F"           # frame A aux (expect $AA)
  sleep 1
  echo "mem 4000 400F"              # frame B main (expect $AA)
  sleep 1
  echo "memaux 4000 400F"           # frame B aux (expect $55)
  sleep 1
  echo "mem 50 66"                  # flip counter $63/$64, PAGE2 marker $65
  sleep 1
  echo "swstate"                    # full soft-switch state (mode 5 setup)
  sleep 2
  echo "runvbl"                     # headless note: plain `run` does not
  sleep 4                           # reliably advance the VBL flag the flip
  echo "run 100000"                 # loop polls via $C019, so pace with runvbl
  sleep 5
  echo "mem 50 66"                  # counter advanced ~6-7; $65 (PAGE2 state)
  sleep 1
  echo "swstate PAGE2"              # hardware PAGE2 state
  sleep 1
  echo "runvbl"
  sleep 4
  echo "run 100000"                 # second window
  sleep 5
  echo "mem 50 66"                  # counter advanced again (~1 flip/field)
  sleep 1
  echo "qq"
  sleep 3
} | mvn -q exec:java -Dexec.mainClass="jace.JaceLauncher" -Dexec.args="--terminal" > "$LOG" 2>&1
echo "mvn exit=$?"
wc -l "$LOG"