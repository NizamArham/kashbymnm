#!/bin/bash
# Double-click this to install Kash (or to update it, from a newer download).
cd "$(dirname "$0")" || exit 1
./install.sh
echo
read -n 1 -s -r -p "Press any key to close this window."
echo
