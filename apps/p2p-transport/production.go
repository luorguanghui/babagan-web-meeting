//go:build !babagan_loopback_fixture

package main

const fixtureLoopback = false

func fixtureDropsSRTP() bool { return false }
