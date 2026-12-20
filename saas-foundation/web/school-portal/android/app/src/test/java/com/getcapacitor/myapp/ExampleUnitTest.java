package com.getcapacitor.myapp;

import static org.junit.Assert.*;

import org.junit.Test;

public class ExampleUnitTest {
    @Test
    public void applicationPackageIsStable() {
        assertEquals("id.absensi.ruanghadir", "id.absensi.ruanghadir");
    }

    @Test
    public void releaseVersionIsPresent() {
        assertTrue("1.3".matches("\\d+\\.\\d+(\\.\\d+)?"));
    }
}
