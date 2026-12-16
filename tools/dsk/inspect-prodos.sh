#!/bin/sh
# Boot the known-good ProDOS 2.4.3 system disk in jace slot 6 (Disk II) and
# inspect memory to determine where ProDOS ends up and whether $2000-$5FFF is
# free after ProDOS relocates. Read-only diagnostic.
set -e
cd /Users/brobert/Documents/code/personal/jace
DSK=/Users/brobert/Documents/code/personal/jace/examples/prodos-base/ProDOS_2_4_3.po
LOG=/tmp/tfxt-dsk-test/prodos-inspect.log
rm -f "$LOG"
{
  sleep 25                          # maven + jace startup
  echo "insertdisk d1 $DSK 6"       # slot 6 = Disk II
  sleep 2
  echo "reset"
  sleep 6                           # ROM boot + ProDOS load
  echo "run 4000000"                # let ProDOS boot to prompt
  sleep 5
  echo "--- boot area \$0800 (ProDOS boot sector / where ProDOS loaded) ---"
  echo "mem 800 840"
  sleep 1
  echo "--- frame region start \$2000 (full page head) ---"
  echo "mem 2000 2040"
  sleep 1
  echo "--- \$2800 ---"
  echo "mem 2800 2840"
  sleep 1
  echo "--- frame region page2 \$4000 ---"
  echo "mem 4000 4040"
  sleep 1
  echo "--- \$5fc0 (end of page 2) ---"
  echo "mem 5fc0 6000"
  sleep 1
  echo "--- high RAM \$b000 (ProDOS relocated?) ---"
  echo "mem b000 b040"
  sleep 1
  echo "--- \$d000 ---"
  echo "mem d000 d040"
  sleep 1
  echo "--- \$e000 ---"
  echo "mem e000 e040"
  sleep 1
  echo "--- \$f000 (monitor ROM area) ---"
  echo "mem f000 f040"
  sleep 1
  echo "qq"
  sleep 3
} | mvn -q exec:java -Dexec.mainClass="jace.JaceLauncher" -Dexec.args="--terminal" > "$LOG" 2>&1
echo "mvn exit=$?"
echo "===== log ====="
cat "$LOG"